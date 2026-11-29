import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { executablePathsUnconfirmed } from '@agent-box/git';
import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { GitWorkspace } from '../boxes/git.fixture.ts';
import type { Box } from '../boxes/state.ts';
import type { CommandContext } from './command.ts';

import { commitInGuest, createGitWorkspace } from '../boxes/git.fixture.ts';
import { seedRepository } from '../boxes/git.ts';
import { reviewBox } from '../boxes/landing.ts';
import { boxLabels, machineName } from '../boxes/machine.ts';
import { mountedStatus, sharedMounts, storeBox } from '../boxes/state.fixture.ts';
import { newBox } from '../boxes/state.ts';
import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { classify } from '../output/errors.ts';
import { redirectProgress } from '../output/progress.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { landCommand, landWithHint } from './land.ts';

describe('landWithHint', () => {
  it('names --allow-executable when the landing refuses execution-sensitive paths', () => {
    const paths = ['.github/workflows/ci.yml', 'bin/run'];
    const refusal = executablePathsUnconfirmed(paths);
    expect(() =>
      landWithHint(() => {
        throw refusal;
      }),
    ).toThrow(
      'Review these host or CI executable paths, then rerun abx land with --allow-executable:\n' +
        '.github/workflows/ci.yml\nbin/run',
    );
    let thrown: unknown;
    try {
      landWithHint(() => {
        throw refusal;
      });
    } catch (error) {
      thrown = error;
    }

    expect(classify(thrown).code).toBe('executable-paths-unconfirmed');
  });

  it('does not treat an error that only quotes the refusal text as the refusal', () => {
    const lookalike = new Error(
      'Confirm changes to these host or CI executable paths first:\nMakefile',
    );
    expect(() =>
      landWithHint(() => {
        throw lookalike;
      }),
    ).toThrow(lookalike);
  });

  it('passes other failures and results through', () => {
    const failure = new Error('Something else.');
    expect(() =>
      landWithHint(() => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(landWithHint(() => 'abc')).toBe('abc');
  });
});

const unexpected = (): never => {
  throw new Error('Landing attempted an unexpected machine command.');
};

const REPO_ID = '5a0b1e8a-7a5c-4b52-bb59-6a1d1f1d7f10';
const BOX = 'fix-auth';
const OFFLINE = networkPolicy('off', []);

describe('landCommand --json', () => {
  let root: string;
  let home: string;
  let workspace: GitWorkspace;
  let box: Box;
  let originalCwd: string;
  let originalHome: string | undefined;
  let printed: Array<string>;
  let restore: Array<() => void>;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalHome = process.env.ABX_HOME;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-land-command-')));
    home = join(root, 'abx-home');
    process.env.ABX_HOME = home;
    openHome();
    workspace = createGitWorkspace();
    registerWorkspace(home, workspace.hostDir, 'git', REPO_ID);
    box = storeBox(home, {
      ...newBox({
        name: BOX,
        workspaceId: REPO_ID,
        workspacePath: workspace.repo.root,
        base: workspace.repo.base,
        template: 'template-fixture',
        network: OFFLINE,
        agents: [],
        bindings: [],
      }),
      ready: true,
    });
    seedRepository(workspace.vm, workspace.repo, BOX);
    process.chdir(workspace.hostDir);
    printed = [];
    redirectProgress({ interactive: () => false });
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    restore = [() => log.mockRestore(), () => error.mockRestore()];
  });

  afterEach(() => {
    for (const undo of restore) {
      undo();
    }

    redirectProgress();
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      delete process.env.ABX_HOME;
    } else {
      process.env.ABX_HOME = originalHome;
    }

    workspace.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const land = (argv: Array<string>): number =>
    landCommand.run(parseArgs(argv, { command: 'land', flags: landCommand.flags }), {
      commands: [],
      lock: LOCK,
      dispatch: () => 0,
      openHost: () => ({ home, backend: backend(), lock: LOCK }),
      replace: () => 0,
    } satisfies CommandContext);

  const review = (mode: 'fast-forward' | 'squash'): void => {
    reviewBox(
      {
        home,
        repo: workspace.repo,
        workspaceId: REPO_ID,
        kind: 'git',
        backend: backend(),
        lock: LOCK,
      },
      BOX,
      { mode, present: () => {} },
    );
  };

  const lastJson = () => parseJsonOutput(printed.at(-1) ?? '');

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

  it('prints the landing result, then already-landed when repeated', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review('fast-forward');
    expect(land([BOX, '--json'])).toBe(0);
    expect(lastJson()).toEqual({
      box: BOX,
      mode: 'fast-forward',
      result: 'landed',
      head: expect.stringMatching(/^[0-9a-f]{40,64}$/u),
      landed: tip,
      staged: false,
    });

    expect(land([BOX, '--json'])).toBe(0);
    expect(lastJson()).toEqual({
      box: BOX,
      mode: 'fast-forward',
      result: 'already-landed',
      head: expect.stringMatching(/^[0-9a-f]{40,64}$/u),
      landed: tip,
      staged: false,
    });
  });

  it('reports a staged squash', () => {
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review('squash');
    expect(land([BOX, '--squash', '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({
      mode: 'squash',
      result: 'landed',
      landed: tip,
      staged: true,
    });
  });
});
