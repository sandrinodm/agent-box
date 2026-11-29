import type { GitReview, LandingMode } from '@agent-box/git';
import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { GitError, inspectRepository } from '@agent-box/git';
import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { GitWorkspace } from './git.fixture.ts';
import type { GitBoxContext } from './host.ts';
import type { Box } from './state.ts';

import { assertLockLocation } from '../lock.fixture.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { commitInGuest, createGitWorkspace, runGit } from './git.fixture.ts';
import { seedRepository } from './git.ts';
import { landBox, reviewBox } from './landing.ts';
import { boxLabels, machineName } from './machine.ts';
import { mountedStatus, sharedMounts, storeBox } from './state.fixture.ts';
import { newBox, readBox } from './state.ts';

const REPO_ID = '5a0b1e8a-7a5c-4b52-bb59-6a1d1f1d7f10';
const BOX = 'fix-auth';
const OFFLINE = networkPolicy('off', []);
const LANDING_MODES: Array<LandingMode> = ['fast-forward', 'merge', 'squash'];

let workspace: GitWorkspace;
let home: string;
let box: Box;
let acquired: Array<string>;
let released: number;
let context: GitBoxContext;

beforeEach(() => {
  workspace = createGitWorkspace();
  home = mkdtempSync(join(tmpdir(), 'abx-landing-home-'));
  acquired = [];
  released = 0;
  const created = newBox({
    name: BOX,
    workspaceId: REPO_ID,
    workspacePath: workspace.repo.root,
    base: workspace.repo.base,
    template: 'template-fixture',
    network: OFFLINE,
    agents: [],
    bindings: [],
  });
  registerWorkspace(home, join(home, 'repo'), 'git', REPO_ID);
  box = storeBox(home, { ...created, ready: true });
  context = {
    home,
    repo: workspace.repo,
    workspaceId: REPO_ID,
    kind: 'git',
    backend: backend(),
    lock: {
      acquire: (path) => {
        assertLockLocation(path);
        acquired.push(path);
        return 1;
      },
      release: () => {
        released += 1;
      },
    },
  };
  seedRepository(workspace.vm, workspace.repo, BOX);
});

afterEach(() => {
  workspace.cleanup();
  rmSync(home, { recursive: true, force: true });
});

const review = (mode: LandingMode = 'fast-forward'): GitReview =>
  reviewBox(context, BOX, { mode, present: () => {} });

describe('reviewBox', () => {
  it('presents the review of the task branch against the recorded base', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    const presented: Array<GitReview> = [];
    const result = reviewBox(context, BOX, {
      mode: 'fast-forward',
      present: (value) => presented.push(value),
    });
    expect(result.token.candidate).toBe(tip);
    expect(result.token.base).toBe(workspace.repo.base);
    expect(presented).toEqual([result]);
  });

  it('counts the reviewed commits and the lines changed per file', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'one\ntwo\n');
    commitInGuest(workspace, BOX, 'other.txt', 'three\n');
    const result = review();
    expect(result.commits).toBe(2);
    expect(result.files).toEqual([
      { path: 'feature.txt', added: 2, removed: 0 },
      { path: 'other.txt', added: 1, removed: 0 },
    ]);
  });

  it('binds the review to the requested landing mode', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    expect(review('squash').token.mode).toBe('squash');
  });

  it('rejects a box that has no state', () => {
    expect(() => reviewBox(context, 'other', { mode: 'merge', present: () => {} })).toThrow(
      'No managed box has that name in this repository.',
    );
  });
});

describe('landBox', () => {
  it('lands under the checkout landing lock and records the landed guest commit', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    const outcome = landBox(context, BOX, { mode: 'fast-forward', allowExecutablePaths: false });
    expect(outcome).toEqual({ result: 'landed', head: outcome.head, landed: tip });
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(outcome.head);
    expect(readBox(home, REPO_ID, BOX)?.landed).toBe(tip);
    expect(acquired).toContain(join(workspace.repo.commonDir, 'abx', 'land.lock'));
    expect(released).toBe(acquired.length);
  });

  it.each(LANDING_MODES)('reports already-landed when repeating an intact %s', (mode) => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review(mode);
    const options = { mode, allowExecutablePaths: false };
    const first = landBox(context, BOX, options);
    const second = landBox(context, BOX, options);
    expect(second).toEqual({ result: 'already-landed', head: first.head, landed: tip });
    expect(released).toBe(acquired.length);
  });

  it('applies a fresh review of the same tip on a second branch in a linked checkout', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    const options = { mode: 'fast-forward', allowExecutablePaths: false } as const;
    review();
    landBox(context, BOX, options);
    const other = join(home, 'other');
    runGit(workspace.hostDir, ['worktree', 'add', '-b', 'other', other, workspace.repo.base]);
    context = { ...context, repo: inspectRepository(other) };

    expect(expectGitError(() => landBox(context, BOX, options)).code).toBe('review-stale');
    expect(runGit(other, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);

    review();
    expect(landBox(context, BOX, options)).toEqual({ result: 'landed', head: tip, landed: tip });
    expect(runGit(other, ['rev-parse', 'HEAD'])).toBe(tip);
  });

  it('checks the requested branch after acquiring the landing lock', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    const allowed = { mode: 'fast-forward', allowExecutablePaths: false } as const;
    review();
    const acquire = context.lock.acquire;
    const lock = {
      ...context.lock,
      acquire: (path: string): number => {
        if (path === join(workspace.repo.commonDir, 'abx', 'land.lock')) {
          runGit(workspace.hostDir, ['switch', '-c', 'other']);
          const repo = inspectRepository(workspace.hostDir);
          reviewBox({ ...context, repo }, BOX, { mode: 'fast-forward', present: () => {} });
        }

        return acquire(path);
      },
    };
    const pending = { ...context, lock };
    expect(() => landBox(pending, BOX, { ...allowed, expectedRef: workspace.repo.branch })).toThrow(
      'The destination branch changed before landing.',
    );
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
    expect(landBox(context, BOX, allowed).head).toBe(tip);
  });

  it('requires another review when a previously applied result is discarded', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    const squash = { mode: 'squash', allowExecutablePaths: false } as const;
    review('squash');
    landBox(context, BOX, squash);
    runGit(workspace.hostDir, ['reset', '--hard', workspace.repo.base]);

    expect(expectGitError(() => landBox(context, BOX, squash)).code).toBe('review-stale');
    expect(runGit(workspace.hostDir, ['diff', '--cached', '--name-only'])).toBe('');

    review('fast-forward');
    const outcome = landBox(context, BOX, { ...squash, mode: 'fast-forward' });
    expect(outcome).toEqual({ result: 'landed', head: tip, landed: tip });
  });

  it('lands new commits made after an earlier landing', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    landBox(context, BOX, { mode: 'fast-forward', allowExecutablePaths: false });
    const tip = commitInGuest(workspace, BOX, 'more.txt', 'more\n');
    // Each abx invocation inspects the checkout afresh.
    context = { ...context, repo: inspectRepository(workspace.repo.root) };
    review();
    const outcome = landBox(context, BOX, { mode: 'fast-forward', allowExecutablePaths: false });
    expect(outcome.result).toBe('landed');
    expect(outcome.landed).toBe(tip);
  });

  it('stages a squash without committing it', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review('squash');
    landBox(context, BOX, { mode: 'squash', allowExecutablePaths: false });
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
    expect(runGit(workspace.hostDir, ['diff', '--cached', '--name-only'])).toBe('feature.txt');
  });

  it('rejects a landing for another mode than the review and releases the lock', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review('fast-forward');
    expect(() => landBox(context, BOX, { mode: 'squash', allowExecutablePaths: false })).toThrow(
      GitError,
    );
    expect(released).toBe(acquired.length);
    expect(readBox(home, REPO_ID, BOX)?.landed).toBeUndefined();
  });

  it('rejects a checkout that moved since the review and records nothing', () => {
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    writeFileSync(join(workspace.hostDir, 'host.txt'), 'host work\n');
    runGit(workspace.hostDir, ['add', '--all']);
    runGit(workspace.hostDir, ['commit', '-qm', 'host moved']);
    const failure = expectGitError(() =>
      landBox(context, BOX, { mode: 'fast-forward', allowExecutablePaths: false }),
    );
    expect(failure.code).toBe('review-stale');
    expect(readBox(home, REPO_ID, BOX)?.landed).toBeUndefined();
    expect(released).toBe(acquired.length);
  });

  it('surfaces the unconfirmed execution-sensitive paths and does not record a landing', () => {
    commitInGuest(workspace, BOX, 'Makefile', 'all:\n\ttrue\n');
    review();
    const failure = expectGitError(() =>
      landBox(context, BOX, { mode: 'fast-forward', allowExecutablePaths: false }),
    );
    expect(failure.code).toBe('executable-paths-unconfirmed');
    expect(failure.paths).toEqual(['Makefile']);
    expect(readBox(home, REPO_ID, BOX)?.landed).toBeUndefined();
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
  });
});

const isGitError = (value: unknown): value is { code: string; paths: ReadonlyArray<string> } =>
  typeof value === 'object' &&
  value !== null &&
  'name' in value &&
  value.name === 'GitError' &&
  'code' in value &&
  typeof value.code === 'string' &&
  'paths' in value &&
  Array.isArray(value.paths);

const expectGitError = (action: () => void) => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    if (isGitError(error)) {
      return error;
    }

    throw new Error('Expected a GitError.', { cause: error });
  }

  throw new Error('Expected a GitError.');
};

const unexpected = (): never => {
  throw new Error('Landing attempted an unexpected machine command.');
};

const backend = (): FakeSmolvm => {
  const status: FakeStatus = {
    name: machineName(box),
    state: 'running',
    reportedState: 'running',
    labels: boxLabels(box),
    network: false,
    hosts: [],
    ...mountedStatus(box),
    ports: 0,
    credentials: [],
    additionalEgress: false,
    hostAttachments: false,
  };
  const vm: FakeVm = {
    start: unexpected,
    stop: unexpected,
    refreshCredential: unexpected,
    removeCredential: unexpected,
    invocation: unexpected,
    exec: (argv, options) => workspace.vm.exec(argv, options),
    copyTo: (source, destination) => workspace.vm.copyTo(source, destination),
    copyFrom: (source, destination, limit) => workspace.vm.copyFrom(source, destination, limit),
  };
  return {
    create: unexpected,
    setLabel: unexpected,
    disableNetwork: unexpected,
    pack: unexpected,
    delete: unexpected,
    list: () => [status],
    machine: () => vm,
    status: () => status,
    networkEvidence: (observed) => expectedNetEvidence(OFFLINE, observed, sharedMounts(observed)),
  };
};
