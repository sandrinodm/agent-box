import type { FakeSmolvm, FakeStatus } from '@agent-box/smolvm/testing';

import { expectedNetEvidence } from '@agent-box/network/testing';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { Box } from './state.ts';

import { guestProfileDirectory } from '../home.ts';
import { CliError } from '../output/cli-error.ts';
import { classify, formatError } from '../output/errors.ts';
import { hexPrefix } from '../workspaces/identity.ts';
import { boxStagingPath } from './git.ts';
import { boxLabels } from './machine.ts';
import { removeBox } from './removal.ts';
import { ensureTestWorkspace, sharedMounts, storeBox } from './state.fixture.ts';
import { boxDirectory, readBox } from './state.ts';
import { LOCK, makeBox, OFFLINE_POLICY, REPO_ID, statusFor } from './stop.fixture.ts';

const BASE = '7ed015a773180ed678a1a024d4f374ba20b0228c';
const GUEST_COMMIT = '1111111111111111111111111111111111111111';

type Machine = { status: FakeStatus; events: Array<string>; tip: string };

describe('removeBox', () => {
  it('refuses a running box without --force and leaves it intact', () => {
    withHome((home) => {
      const box = saveBox(home, makeBox('busy'));
      const machine = fakeMachine(box, 'running');
      expect(() => removeBox(context(home, machine), 'busy', { force: false })).toThrow(
        'Box busy is running. Stop it with abx stop busy first',
      );
      expect(machine.events).toEqual([]);
      expect(readBox(home, REPO_ID, 'busy')).toBeDefined();
    });
  });

  it('stops a running box with --force, deletes its machine and staging, then archives it', () => {
    withHome((home) => {
      const box = saveBox(home, makeBox('busy'));
      const machine = fakeMachine(box, 'running');
      const ctx = context(home, machine);
      const staging = boxStagingPath(home, box);
      mkdirSync(staging, { recursive: true });
      writeFileSync(join(box.transcripts, 'session.jsonl'), '{}\n');
      const lock = join(home, 'locks', 'workspaces', REPO_ID, 'busy.lock');
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, '');

      const removed = removeBox(ctx, 'busy', { force: true });
      const workspace = ensureTestWorkspace(home, REPO_ID);
      expect(removed).toEqual({
        id: box.id,
        archive: join(workspace, 'archive', `busy-${box.id.slice(0, 8)}`),
        machine: machine.status.name,
        machineMissing: false,
      });
      expect(machine.events).toEqual(['stop', 'delete']);
      expect(readBox(home, REPO_ID, 'busy')).toBeUndefined();
      expect(existsSync(staging)).toBe(false);
      expect(existsSync(boxDirectory(home, box))).toBe(false);
      expect(readdirSync(removed.archive).toSorted()).toEqual(['box.json', 'transcripts']);
      expect(existsSync(join(removed.archive, 'transcripts', 'session.jsonl'))).toBe(true);
      expect(existsSync(lock)).toBe(true);
    });
  });

  it('can be retried after a crash before the rename, and extends a taken archive name', () => {
    withHome((home) => {
      const box = saveBox(home, makeBox('retry'));
      const machine = fakeMachine(box, 'stopped');
      const workspace = ensureTestWorkspace(home, REPO_ID);
      writeFileSync(join(workspace, 'archive'), '');
      expect(() => removeBox(context(home, machine), 'retry', { force: true })).toThrow(
        'Could not safely use a private directory.',
      );
      expect(machine.events).toEqual(['delete']);
      expect(readBox(home, REPO_ID, 'retry')).toEqual(box);

      rmSync(join(workspace, 'archive'));
      const taken = join(workspace, 'archive', `retry-${box.id.slice(0, 8)}`);
      mkdirSync(taken, { recursive: true, mode: 0o700 });
      const ctx = { ...context(home, machine), backend: fakeBackend(undefined, []) };
      expect(() => removeBox(ctx, 'retry', { force: false })).toThrow('--force to remove');
      const removed = removeBox(ctx, 'retry', { force: true });
      expect(removed.machineMissing).toBe(true);
      expect(removed.archive).toBe(join(workspace, 'archive', `retry-${hexPrefix(box.id, 12)}`));
      expect(statSync(join(removed.archive, 'transcripts')).isDirectory()).toBe(true);
      expect(readdirSync(taken)).toEqual([]);
    });
  });

  it('refuses a stopped Git box whose task branch has unlanded commits', () => {
    withHome((home) => {
      const box = saveBox(home, readyBox('work'));
      const machine = fakeMachine(box, 'stopped', GUEST_COMMIT);
      const failure = classifiedFailure(() =>
        removeBox(context(home, machine), 'work', { force: false }),
      );
      expect(failure.code).toBe('unlanded-commits');
      expect(failure.message.startsWith('Box work has guest commits that were never landed.')).toBe(
        true,
      );
      expect(machine.events).toEqual(['start', 'exec git', 'exec ps', 'stop']);
      expect(readBox(home, REPO_ID, 'work')).toBeDefined();
    });
  });

  it('keeps the code of a failure while checking for unlanded commits', () => {
    withHome((home) => {
      const box = saveBox(home, readyBox('work'));
      const ctx = context(home, fakeMachine(box, 'stopped', GUEST_COMMIT));
      const failing = {
        ...ctx,
        backend: {
          ...ctx.backend,
          machine: (name: string) => ({
            ...ctx.backend.machine(name),
            start: (): never => {
              throw new CliError('lock-busy', 'The machine is locked.');
            },
          }),
        },
      };
      let thrown: unknown;
      try {
        removeBox(failing, 'work', { force: false });
      } catch (error) {
        thrown = error;
      }

      expect(classify(thrown)).toMatchObject({ code: 'lock-busy', retryable: true });
      expect(
        formatError(thrown).startsWith(
          'Could not check box work for unlanded commits: The machine is locked. Use abx rm',
        ),
      ).toBe(true);
      expect(formatError(thrown).endsWith('--force to remove it without checking.')).toBe(true);
      expect(readBox(home, REPO_ID, 'work')).toBeDefined();
    });
  });

  it('deletes a stopped Git box whose tip is its base or the last landed commit', () => {
    withHome((home) => {
      const unchanged = saveBox(home, readyBox('clean'));
      const first = fakeMachine(unchanged, 'stopped', BASE);
      removeBox(context(home, first), 'clean', { force: false });
      expect(first.events).toEqual(['start', 'exec git', 'exec ps', 'stop', 'delete']);
      expect(readBox(home, REPO_ID, 'clean')).toBeUndefined();

      const landed = saveBox(home, { ...readyBox('landed'), landed: GUEST_COMMIT });
      const second = fakeMachine(landed, 'stopped', GUEST_COMMIT);
      removeBox(context(home, second), 'landed', { force: false });
      expect(second.events.at(-1)).toBe('delete');
      expect(readBox(home, REPO_ID, 'landed')).toBeUndefined();
    });
  });

  it('requires --force when the machine is missing, and then archives the host state', () => {
    withHome((home) => {
      saveBox(home, makeBox('gone'));
      const backend = fakeBackend(undefined, []);
      const ctx = {
        home,
        backend,
        lock: LOCK,
        repo: null,
        workspaceId: REPO_ID,
        kind: 'git' as const,
      };
      expect(() => removeBox(ctx, 'gone', { force: false })).toThrow('--force to remove');
      const removed = removeBox(ctx, 'gone', { force: true });
      expect(removed.machineMissing).toBe(true);
      expect(existsSync(join(removed.archive, 'box.json'))).toBe(true);
      expect(readBox(home, REPO_ID, 'gone')).toBeUndefined();
    });
  });

  it('never deletes a machine whose labels belong to another box', () => {
    withHome((home) => {
      const box = saveBox(home, makeBox('foreign'));
      const machine = fakeMachine(box, 'stopped');
      machine.status.labels['agent-box.id'] = REPO_ID;
      expect(() => removeBox(context(home, machine), 'foreign', { force: true })).toThrow(
        'disk was preserved',
      );
      expect(machine.events).toEqual([]);
    });
  });

  it.each(['installing', 'active', 'returning'])(
    'preserves the box and its %s login lease when the machine is missing',
    (phase) => {
      withHome((home) => {
        const box = profileBox(home);
        const path = writeLease(home, box.id, phase);
        const before = readFileSync(path);
        const staging = boxStagingPath(home, box);
        mkdirSync(staging, { recursive: true });
        const locks: Array<string> = [];
        const ctx = {
          ...context(home, fakeMachine(box, 'stopped')),
          backend: fakeBackend(undefined, []),
          lock: {
            ...LOCK,
            acquire: (file: string) => {
              locks.push(file);
              return LOCK.acquire(file);
            },
          },
        };
        const failure = classifiedFailure(() => removeBox(ctx, box.name, { force: true }));
        expect(failure.code).toBe('machine-missing');
        expect(failure.hint).toContain('abx stop');
        expect(locks).toContain(join(home, 'locks/profiles/guest/agy/personal.lock'));
        expect(readFileSync(path)).toEqual(before);
        expect(readBox(home, REPO_ID, box.name)).toEqual(box);
        expect(existsSync(staging)).toBe(true);
      });
    },
  );

  it.each([
    { holder: '', phase: 'available' },
    { holder: REPO_ID, phase: 'active' },
  ])(
    'archives a missing machine without changing an unrelated $phase lease',
    ({ holder, phase }) => {
      withHome((home) => {
        const box = profileBox(home);
        const path = writeLease(home, holder, phase);
        const before = readFileSync(path);
        const ctx = {
          ...context(home, fakeMachine(box, 'stopped')),
          backend: fakeBackend(undefined, []),
        };
        expect(removeBox(ctx, box.name, { force: true }).machineMissing).toBe(true);
        expect(readFileSync(path)).toEqual(before);
        expect(readBox(home, REPO_ID, box.name)).toBeUndefined();
      });
    },
  );
});

function profileBox(home: string): Box {
  return saveBox(home, {
    ...makeBox('shared'),
    agents: ['agy'],
    loginProfile: 'personal',
    network: { mode: 'restricted', hosts: ['accounts.google.com'] },
    auth: [{ agent: 'agy', provider: 'google', mode: 'account', from: 'native://guest' }],
  });
}

function writeLease(home: string, holder: string, phase: string): string {
  const directory = guestProfileDirectory(home, 'agy', 'personal');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'profile.json');
  const scope = {
    agent: 'agy',
    provider: 'google',
    mode: 'account',
    name: 'personal',
    access: 'global',
  };
  const token = phase === 'active' ? '' : Buffer.from('fixture').toString('base64');
  writeFileSync(path, JSON.stringify({ scope, holder, phase, token }), { mode: 0o600 });
  return path;
}

function readyBox(name: string): Box {
  return { ...makeBox(name), ready: true };
}

function saveBox(home: string, box: Box): Box {
  return storeBox(home, box);
}

function fakeMachine(box: Box, state: 'running' | 'stopped', tip = BASE): Machine {
  const status = statusFor(box);
  status.labels = boxLabels(box);
  status.state = state;
  status.reportedState = state;
  return { status, events: [], tip };
}

function context(home: string, machine: Machine) {
  const backend = fakeBackend(machine, machine.events);
  return { home, backend, lock: LOCK, repo: null, workspaceId: REPO_ID, kind: 'git' as const };
}

const unexpected = (): never => {
  throw new Error('Removal ran an unexpected machine command.');
};

function fakeBackend(machine: Machine | undefined, events: Array<string>): FakeSmolvm {
  const setState = (state: 'running' | 'stopped'): void => {
    if (machine) {
      machine.status.state = state;
      machine.status.reportedState = state;
    }
  };
  return {
    create: unexpected,
    delete: (name) => {
      expect(name).toBe(machine?.status.name ?? '');
      events.push('delete');
    },
    list: () => (machine ? [machine.status] : []),
    status: (name) => (machine?.status.name === name ? machine.status : undefined),
    networkEvidence: (status) => expectedNetEvidence(OFFLINE_POLICY, status, sharedMounts(status)),
    pack: unexpected,
    setLabel: unexpected,
    disableNetwork: unexpected,
    machine: () => ({
      start: () => {
        events.push('start');
        setState('running');
      },
      stop: () => {
        events.push('stop');
        setState('stopped');
      },
      exec: (args) => {
        const command = args[0] === 'git' ? 'git' : String(args[0]);
        if (command === 'git' || command === 'ps') {
          events.push('exec ' + command);
        }

        const stdout = command === 'git' ? (machine?.tip ?? '') + '\n' : '';
        return { code: 0, stdout, stderr: '' };
      },
      copyTo: unexpected,
      copyFrom: unexpected,
      invocation: unexpected,
      refreshCredential: unexpected,
      removeCredential: unexpected,
    }),
  };
}

function withHome(action: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'abx-rm-'));
  try {
    action(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const classifiedFailure = (action: () => void): ReturnType<typeof classify> => {
  try {
    action();
  } catch (error) {
    return classify(error);
  }

  throw new Error('The action did not fail.');
};
