import type { Smolvm, Vm } from '@agent-box/smolvm';

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Host, HostOptions } from '../../boxes/host.ts';
import type { Lock } from '../../lock.ts';

import { createGitWorkspace, runGit } from '../../boxes/git.fixture.ts';
import { boxLabels, machineName } from '../../boxes/machine.ts';
import { storeBox } from '../../boxes/state.fixture.ts';
import { makeBackend, makeBox, REPO_ID, statusFor } from '../../boxes/stop.fixture.ts';
import { openHome } from '../../home.ts';
import { LOCK } from '../../lock.fixture.ts';
import { fixturePlatform } from '../../platform/platform.fixture.ts';
import { writeMarker } from '../../workspaces/marker.ts';
import { findWorkspace } from '../../workspaces/registry.ts';
import { registerWorkspace } from '../../workspaces/workspaces.fixture.ts';
import { withSelectedGitBox } from '../box-selection.ts';
import { createTui } from './model.ts';
import { readAuthSubjects, readBoxRenewals } from './snapshot-auth.ts';
import { readTuiSnapshot } from './snapshot.ts';
import { verifyWorkspaceTarget } from './target-guard.ts';

const OTHER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

function withEnvAndCwd<T>(home: string, cwd: string, action: () => T): T {
  const originalHome = process.env.ABX_HOME;
  const originalCwd = process.cwd();
  process.env.ABX_HOME = home;
  process.chdir(cwd);
  try {
    return action();
  } finally {
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env.ABX_HOME;
    } else {
      process.env.ABX_HOME = originalHome;
    }
  }
}

describe('readTuiSnapshot', () => {
  it('targets the displayed linked worktree while keeping the shared workspace identity', () => {
    const git = createGitWorkspace();
    const home = join(git.root, 'abx-home');
    const linked = join(git.root, 'linked');
    try {
      runGit(git.hostDir, ['worktree', 'add', '-b', 'feature', linked]);
      runGit(linked, ['commit', '--allow-empty', '-m', 'feature head']);
      const nested = join(linked, 'nested');
      mkdirSync(nested);
      withEnvAndCwd(home, nested, () => {
        openHome();
        const workspaceId = registerWorkspace(home, git.repo.root, 'git');
        const box = storeBox(home, {
          ...makeBox('existing-task'),
          workspaceId,
          workspacePath: git.repo.root,
          base: git.repo.base,
          ready: true,
        });
        const checkoutPath = realpathSync(linked);
        const linkHead = runGit(linked, ['rev-parse', 'HEAD']);
        expect(linkHead).not.toBe(git.repo.base);
        const backend = makeBackend([statusFor(box)], []);
        const openHost = () => ({ home, lock: LOCK, backend });
        const snapshot = readTuiSnapshot({ platform: fixturePlatform(), lock: LOCK, openHost });
        expect(snapshot.repo).toMatchObject({
          branch: 'feature',
          head: linkHead,
          warning: undefined,
          workspaceId,
          workspacePath: git.repo.root,
          checkoutPath,
        });
        expect(snapshot.boxes).toMatchObject([
          { name: box.name, inCurrentWorkspace: true, id: box.id },
        ]);

        const tui = createTui({
          ...snapshot,
          image: {
            present: true,
            template: 'template-fixture',
            agents: [],
            guestArch: null,
            metadataVersion: null,
            digest: null,
            artifactDigest: null,
          },
        });
        const expected = {
          workspaceId,
          workspaceKind: 'git',
          workspacePath: git.repo.root,
          checkoutPath,
          checkoutRef: 'refs/heads/feature',
        } as const;
        const diff = tui.handleKey('d'.charCodeAt(0));
        expect(diff).toMatchObject({
          args: ['-C', checkoutPath, 'diff', box.name],
          expectedTarget: expected,
        });
        tui.handleKey('n'.charCodeAt(0));
        const create = tui.handleKey(13);
        expect(create).toMatchObject({
          kind: 'attach',
          expectedTarget: { ...expected, createBoxName: 'feature' },
        });
        if (typeof create !== 'object' || create.kind !== 'attach') {
          throw new Error('The create dialog did not submit an attach action.');
        }

        expect(create.args.slice(0, 2)).toEqual(['-C', checkoutPath]);
        expect(() => verifyWorkspaceTarget(home, expected)).not.toThrow();

        const selection = { name: box.name, verb: 'diff' } as const;
        const selectionContext = {
          openHost,
          boxConstraint: { kind: 'git-action', target: expected },
        } as const;
        expect(withSelectedGitBox(selectionContext, selection, ({ repo }) => repo.root)).toBe(
          checkoutPath,
        );

        tui.handleKey('l'.charCodeAt(0));
        runGit(linked, ['switch', '-c', 'other-branch']);
        const land = tui.handleKey(13);
        expect(land).toMatchObject({
          args: ['-C', checkoutPath, 'land', box.name],
          expectedTarget: expected,
        });
        expect(() => verifyWorkspaceTarget(home, expected)).toThrow('changed. Refresh the TUI');

        runGit(linked, ['switch', 'feature']);
        const racingLock: Lock = {
          ...LOCK,
          acquire: (path) => {
            if (path.endsWith(`/${box.name}.lock`)) {
              runGit(linked, ['switch', 'other-branch']);
            }

            return LOCK.acquire(path);
          },
        };
        const racingContext = {
          ...selectionContext,
          openHost: () => ({ home, lock: racingLock, backend }),
        };
        const review = vi.fn<() => void>();
        expect(() => withSelectedGitBox(racingContext, selection, review)).toThrow(
          'changed. Refresh the TUI',
        );
        expect(review).not.toHaveBeenCalled();

        runGit(linked, ['switch', 'feature']);
        writeMarker(join(git.repo.commonDir, 'abx'), OTHER_WORKSPACE_ID, LOCK, { replace: true });
        expect(() => verifyWorkspaceTarget(home, expected)).toThrow('different workspace');
      });
    } finally {
      git.cleanup();
    }
  });

  it('creates nothing in ABX_HOME or workspace and never starts or execs VMs when idle', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-tui-idle-'));
    const home = join(temp, 'abx-home');
    const workspaceDir = join(temp, 'project');
    mkdirSync(workspaceDir);
    const baseBackend = makeBackend([], []);
    const start = vi.fn<Vm['start']>();
    const exec = vi.fn<Vm['exec']>();
    const openHost = vi.fn<(options?: HostOptions) => Host>((_options?: HostOptions) => ({
      home,
      lock: LOCK,
      backend: {
        ...baseBackend,
        machine: (name: string) => ({
          ...baseBackend.machine(name),
          start,
          exec,
        }),
      },
    }));
    try {
      const snapshot = withEnvAndCwd(home, workspaceDir, () =>
        readTuiSnapshot(
          {
            scratch: true,
            directory: undefined,
            lock: LOCK,
            platform: fixturePlatform(),
            openHost,
          },
          { probeSessions: false, probeRenewals: false },
        ),
      );
      expect(existsSync(home)).toBe(false);
      expect(readdirSync(workspaceDir)).toEqual([]);
      expect(start).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      expect(snapshot.sessionsProbed).toBe(false);
      expect(snapshot.renewalsStatus).toBe('unprobed');
      expect(snapshot.renewalsError).toBeNull();
      expect(snapshot.authError).toBeNull();
      expect(openHost).toHaveBeenCalledWith(
        expect.objectContaining({
          create: false,
          fresh: true,
          probe: expect.objectContaining({ supported: true }),
        }),
      );
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('skips guest exec when a box stops between inspectBox and live socket probing', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-tui-race-'));
    const home = join(temp, 'abx-home');
    const workspaceDir = join(temp, 'workspace');
    mkdirSync(workspaceDir);
    try {
      withEnvAndCwd(home, workspaceDir, () => {
        openHome();
        registerWorkspace(home, workspaceDir, 'scratch', REPO_ID);
        const box = storeBox(home, {
          ...makeBox('racing'),
          workspaceId: REPO_ID,
          workspacePath: realpathSync(workspaceDir),
          base: null,
          ready: true,
          sessions: [
            {
              name: 'claude',
              program: 'claude',
              term: 'xterm-256color',
              conversation: '11111111-1111-4111-8111-111111111111',
              conversationState: 'confirmed',
            },
          ],
        });
        const runningStatus = statusFor(box);
        const stoppedStatus = {
          ...runningStatus,
          state: 'stopped' as const,
          reportedState: 'stopped',
        };
        const baseBackend = makeBackend([runningStatus], []);
        let statusCalls = 0;
        const start = vi.fn<Vm['start']>();
        const exec = vi.fn<Vm['exec']>();
        const racingBackend: Smolvm = {
          ...baseBackend,
          status: (name: string) => {
            if (name === runningStatus.name) {
              statusCalls += 1;
              return statusCalls === 1 ? runningStatus : stoppedStatus;
            }

            return baseBackend.status(name);
          },
          machine: () => ({
            ...baseBackend.machine(runningStatus.name),
            start,
            exec,
          }),
        };

        const snapshot = readTuiSnapshot(
          {
            scratch: true,
            directory: undefined,
            lock: LOCK,
            platform: fixturePlatform(),
            openHost: () => ({ home, lock: LOCK, backend: racingBackend }),
          },
          { probeSessions: true },
        );
        expect(statusCalls).toBe(2);
        expect(start).not.toHaveBeenCalled();
        expect(exec).not.toHaveBeenCalled();
        const row = snapshot.boxes.find((item) => item.name === 'racing');
        expect(row?.status).toBe('ready');
        expect(row?.workspaceKind).toBe('scratch');
        expect(row?.sessions[0]?.running).toBeNull();
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('emits an error row for a corrupt box.json without failing the rest of the snapshot', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-tui-corrupt-'));
    const home = join(temp, 'abx-home');
    const workspaceDir = join(temp, 'workspace');
    mkdirSync(workspaceDir);
    try {
      withEnvAndCwd(home, workspaceDir, () => {
        openHome();
        registerWorkspace(home, workspaceDir, 'scratch', REPO_ID);
        const healthy = storeBox(home, {
          ...makeBox('healthy'),
          workspaceId: REPO_ID,
          workspacePath: realpathSync(workspaceDir),
          base: null,
          ready: true,
        });
        const workspaceRecord = findWorkspace(home, REPO_ID);
        expect(workspaceRecord).toBeDefined();
        const corruptDir = join(workspaceRecord?.directory ?? '', 'boxes', 'broken-12345678');
        mkdirSync(corruptDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(corruptDir, 'box.json'), '{not valid json', { mode: 0o600 });

        const backend = makeBackend([statusFor(healthy)], []);
        const snapshot = readTuiSnapshot({
          scratch: true,
          directory: undefined,
          lock: LOCK,
          platform: fixturePlatform(),
          openHost: () => ({ home, lock: LOCK, backend }),
        });
        expect(snapshot.boxes.find((item) => item.name === 'healthy')?.status).toBe('ready');
        const broken = snapshot.boxes.find((item) => item.name === 'broken');
        expect(broken).toMatchObject({
          name: 'broken',
          workspaceId: REPO_ID,
          status: 'error',
        });
        expect(broken?.message).toBeTruthy();
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('reports renewalsStatus unavailable when openHost throws and retains per-box renewal errors', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-tui-renewals-'));
    const home = join(temp, 'abx-home');
    const workspaceDir = join(temp, 'workspace');
    mkdirSync(workspaceDir);
    try {
      withEnvAndCwd(home, workspaceDir, () => {
        openHome();
        registerWorkspace(home, workspaceDir, 'git', REPO_ID);
        const failingOpenHost = vi.fn<() => Host>(() => {
          throw new Error('smolvm daemon unreachable');
        });
        const snapshot = readTuiSnapshot(
          {
            scratch: true,
            directory: undefined,
            lock: LOCK,
            platform: fixturePlatform(),
            openHost: failingOpenHost,
          },
          { probeRenewals: true },
        );
        expect(snapshot.renewalsStatus).toBe('unavailable');
        expect(snapshot.renewalsError).toContain('smolvm daemon unreachable');
        expect(snapshot.renewals).toEqual([]);

        const directUnavailable = readBoxRenewals({
          context: { openHost: failingOpenHost },
          home,
          registry: new Map(),
          currentWorkspaceId: REPO_ID,
        });
        expect(directUnavailable).toEqual({
          status: 'unavailable',
          error: expect.stringContaining('smolvm daemon unreachable'),
          reports: [],
        });

        const box = storeBox(home, {
          ...makeBox('drifted'),
          workspaceId: REPO_ID,
          workspacePath: realpathSync(workspaceDir),
          bindings: [{ name: 'api-key', env: 'OPENAI_API_KEY', host: 'api.openai.com' }],
          ready: true,
        });
        const mismatchedStatus = {
          ...statusFor(box),
          name: machineName(box),
          labels: { ...boxLabels(box), 'agent-box.box': 'tampered' },
        };
        const backend = makeBackend([mismatchedStatus], []);
        const perBoxError = readBoxRenewals({
          context: { openHost: () => ({ home, lock: LOCK, backend }) },
          home,
          registry: new Map(),
          currentWorkspaceId: REPO_ID,
        });
        expect(perBoxError.status).toBe('ok');
        expect(perBoxError.error).toBeNull();
        expect(perBoxError.reports).toEqual([
          expect.objectContaining({
            box: 'drifted',
            workspaceId: REPO_ID,
            workspaceKind: 'git',
            error: expect.stringContaining('disagree'),
          }),
        ]);
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('marks auth subjects with explicit error when readiness is unavailable', () => {
    const subjects = readAuthSubjects(undefined, 'config.toml is unreadable');
    expect(subjects.length).toBeGreaterThan(0);
    for (const subject of subjects) {
      expect(subject.error).toBe('config.toml is unreadable');
    }
  });
});

describe('verifyWorkspaceTarget', () => {
  it('accepts matching workspace targets and rejects symlink swaps, marker swaps, missing markers, and duplicate box names', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-target-guard-'));
    const home = join(temp, 'abx-home');
    const dirA = join(temp, 'ws-a');
    const dirB = join(temp, 'ws-b');
    const unlinkedDir = join(temp, 'unlinked');
    const swappedPath = join(temp, 'swapped');
    mkdirSync(dirA);
    mkdirSync(dirB);
    mkdirSync(unlinkedDir);
    try {
      withEnvAndCwd(home, dirA, () => {
        openHome();
        const canonicalA = realpathSync(dirA);
        const canonicalB = realpathSync(dirB);
        const canonicalUnlinked = realpathSync(unlinkedDir);

        registerWorkspace(home, canonicalA, 'scratch', REPO_ID);
        registerWorkspace(home, canonicalB, 'scratch', OTHER_WORKSPACE_ID);
        writeMarker(join(canonicalA, '.abx'), REPO_ID, LOCK);
        writeMarker(join(canonicalB, '.abx'), OTHER_WORKSPACE_ID, LOCK);

        storeBox(home, {
          ...makeBox('shared-name'),
          workspaceId: REPO_ID,
          workspacePath: canonicalA,
          base: null,
          ready: true,
        });
        storeBox(home, {
          ...makeBox('shared-name'),
          workspaceId: OTHER_WORKSPACE_ID,
          workspacePath: canonicalB,
          base: null,
          ready: true,
        });

        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'scratch',
            workspacePath: canonicalA,
            checkoutPath: canonicalA,
          }),
        ).not.toThrow();

        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: undefined,
            workspaceKind: 'scratch',
            workspacePath: canonicalUnlinked,
            checkoutPath: canonicalUnlinked,
            createBoxName: 'fresh-box',
          }),
        ).not.toThrow();

        // Duplicate box name on create must be refused rather than reopening the existing box.
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'scratch',
            workspacePath: canonicalA,
            checkoutPath: canonicalA,
            createBoxName: 'shared-name',
          }),
        ).toThrow(/already exists/u);

        // Symlink pointing to another workspace with a same-named box must be refused.
        symlinkSync(canonicalB, swappedPath);
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'scratch',
            workspacePath: swappedPath,
            checkoutPath: swappedPath,
          }),
        ).toThrow(/now resolves to/u);

        // Unlinked folder that actually carries a registered workspace marker must be refused.
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: undefined,
            workspaceKind: 'scratch',
            workspacePath: canonicalA,
            checkoutPath: canonicalA,
          }),
        ).toThrow(/now linked/u);

        // Missing marker when a registered workspaceId was expected must be refused.
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'scratch',
            workspacePath: canonicalUnlinked,
            checkoutPath: canonicalUnlinked,
          }),
        ).toThrow(/marker.*missing/u);

        // Mismatched marker id at the exact path must be refused.
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'scratch',
            workspacePath: canonicalB,
            checkoutPath: canonicalB,
          }),
        ).toThrow(/different workspace/u);

        // Kind mismatch (expected git, actually scratch) must be refused.
        expect(() =>
          verifyWorkspaceTarget(home, {
            workspaceId: REPO_ID,
            workspaceKind: 'git',
            workspacePath: canonicalA,
            checkoutPath: canonicalA,
          }),
        ).toThrow(/changed kind/u);
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
