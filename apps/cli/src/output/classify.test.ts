import type { FakeSmolvm, FakeStatus } from '@agent-box/smolvm/testing';

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { BoxContext } from '../boxes/host.ts';
import type { ErrorCode } from './cli-error.ts';

import { guardSmolvm, openSmolvm } from '../boxes/backend.ts';
import { resolveWorkspace } from '../boxes/host.ts';
import { openGitBox } from '../boxes/lifecycle.ts';
import { removeBox } from '../boxes/removal.ts';
import { storeBox } from '../boxes/state.fixture.ts';
import { makeBackend, makeBox, REPO_ID, statusFor } from '../boxes/stop.fixture.ts';
import { stopBox } from '../boxes/stop.ts';
import { withSelectedGitBox } from '../commands/box-selection.ts';
import { checkHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { withLock } from '../lock.ts';
import { verifyPolicy } from '../policy.ts';
import { ERROR_CODES } from './cli-error.ts';
import { classify } from './errors.ts';

let root: string;
let home: string;
let savedHome: string | undefined;
let savedSmolvm: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-classify-')));
  home = join(root, 'abx-home');
  mkdirSync(home, { mode: 0o700 });
  savedHome = process.env.ABX_HOME;
  savedSmolvm = process.env.ABX_SMOLVM;
  process.env.ABX_HOME = home;
});

afterEach(() => {
  restoreVariable('ABX_HOME', savedHome);
  restoreVariable('ABX_SMOLVM', savedSmolvm);

  rmSync(root, { recursive: true, force: true });
});

const restoreVariable = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};

/**
 * Returns what an action throws, failing the test when it does not throw an error.
 */
const failure = (action: () => void): Error => {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }

  return expect.unreachable('Expected the action to throw.');
};

const scratchContext = (backend: FakeSmolvm): BoxContext => ({
  home,
  backend,
  lock: LOCK,
  repo: null,
  workspaceId: REPO_ID,
  kind: 'scratch',
  directory: root,
});

const runningBox = (name: string) => {
  const box = storeBox(home, { ...makeBox(name), base: null, ready: true });
  return { box, status: statusFor(box) };
};

const stoppedStatus = (status: FakeStatus): FakeStatus => ({
  ...status,
  state: 'stopped',
  reportedState: 'stopped',
});

const withActiveProcess = (backend: FakeSmolvm): FakeSmolvm => ({
  ...backend,
  machine: (name) => ({
    ...backend.machine(name),
    exec: () => ({ code: 0, stdout: '1000 node\n', stderr: '' }),
  }),
});

const FAILURES: ReadonlyArray<readonly [ErrorCode, () => void]> = [
  [
    'box-running',
    () => {
      const { box, status } = runningBox('busy');
      return removeBox(scratchContext(makeBackend([status], [])), box.name, { force: false });
    },
  ],
  [
    'machine-missing',
    () => {
      const { box } = runningBox('ghost');
      return removeBox(scratchContext(makeBackend([], [])), box.name, { force: false });
    },
  ],
  [
    'box-busy',
    () => {
      const { box, status } = runningBox('working');
      const backend = withActiveProcess(makeBackend([status], []));
      return stopBox({ home, backend, lock: LOCK }, box, { force: false });
    },
  ],
  [
    'policy-mismatch',
    () => {
      const { box, status } = runningBox('open');
      const backend = makeBackend([{ ...status, network: true }], []);
      return stopBox({ home, backend, lock: LOCK }, box, { force: false });
    },
  ],
  [
    'policy-mismatch',
    () => {
      const { box, status } = runningBox('policy');
      return verifyPolicy(
        makeBackend([], []),
        { ...status, hosts: ['example.org'] },
        { policy: box.network, bindings: [], mounts: [] },
      );
    },
  ],
  [
    'box-incomplete',
    () => {
      const box = storeBox(home, { ...makeBox('half'), base: 'a'.repeat(40) });
      const backend = makeBackend([stoppedStatus(statusFor(box))], []);
      return openGitBox({ ...scratchContext(backend), kind: 'git' }, box.name);
    },
  ],
  [
    'workspace-conflict',
    () => {
      const box = storeBox(home, { ...makeBox('wrong-kind'), base: 'a'.repeat(40) });
      return openGitBox(scratchContext(makeBackend([], [])), box.name);
    },
  ],
  [
    'not-git',
    () =>
      withSelectedGitBox(
        {
          scratch: true,
          openHost: () => expect.unreachable('A scratch folder opened the host.'),
        },
        { name: undefined, verb: 'diff', cwd: root },
        () => 0,
      ),
  ],
  ['workspace-refused', () => resolveWorkspace({ scratch: true, cwd: home, home })],
  [
    'layout-mismatch',
    () => {
      writeFileSync(join(home, 'stray.txt'), 'not an abx home');
      return checkHome();
    },
  ],
  [
    'lock-busy',
    () => withLock({ acquire: () => -35, release: () => {} }, join(root, 'x.lock'), () => 1),
  ],
  [
    'backend-unsupported',
    () => {
      process.env.ABX_SMOLVM = 'relative/smolvm';
      return openSmolvm();
    },
  ],
  [
    'backend-failed',
    () => {
      const backend = makeBackend([], []);
      const failing: FakeSmolvm = {
        ...backend,
        status: () => {
          throw new Error('Could not read machine status (exit 1). boom');
        },
      };
      return guardSmolvm(failing).status('any');
    },
  ],
];

describe('classify', () => {
  it.each(FAILURES)('classifies a %s failure by its code', (code, produce) => {
    expect(classify(failure(produce)).code).toBe(code);
  });

  it('marks only a busy lock as retryable', () => {
    for (const [code, produce] of FAILURES) {
      expect(classify(failure(produce)).retryable).toBe(code === 'lock-busy');
    }
  });

  it('keeps the message of a failure it classifies', () => {
    const lock = FAILURES.find(([code]) => code === 'lock-busy');
    if (lock === undefined) {
      throw new Error('Missing lock-busy failure case.');
    }

    expect(classify(failure(lock[1])).message).toBe(
      `Could not lock "${join(root, 'x.lock')}" (errno 35). Retry when the lock is free.`,
    );
  });

  it('describes every code it produces in the error reference', () => {
    const described = new Set(ERROR_CODES.map((entry) => entry.code));
    for (const [code] of FAILURES) {
      expect(described.has(code)).toBe(true);
    }
  });

  it('leaves an unclassified failure as internal', () => {
    expect(classify(new Error('Something unexpected.')).code).toBe('internal');
    expect(classify('not an error').code).toBe('internal');
  });
});
