import type { Smolvm } from '@agent-box/smolvm';

import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tty from 'node:tty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:tty', { spy: true });

import type { Lock } from '../lock.ts';
import type { CommandContext } from './command.ts';

import { storeBox } from '../boxes/state.fixture.ts';
import { archiveBox, readBox } from '../boxes/state.ts';
import { makeBackend, makeBox, REPO_ID, statusFor } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { redirectProgress } from '../output/progress.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { removeCommand } from './rm.ts';
import { UsageError } from './usage-error.ts';

let root: string;
let home: string;
let here: string;
let originalCwd: string;
let originalHome: string | undefined;
let deleted: Array<string>;
let printed: Array<string>;
let errors: Array<string>;
let restore: Array<() => void>;

beforeEach(() => {
  originalCwd = process.cwd();
  originalHome = process.env.ABX_HOME;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-rm-command-')));
  home = join(root, 'abx-home');
  here = join(root, 'project');
  mkdirSync(here);
  process.env.ABX_HOME = home;
  openHome();
  process.chdir(here);
  registerWorkspace(home, here, 'scratch', REPO_ID);
  deleted = [];
  printed = [];
  errors = [];
  redirectProgress({ interactive: () => false });
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line));
  });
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

  rmSync(root, { recursive: true, force: true });
});

const scratchBox = (name: string) => storeBox(home, { ...makeBox(name), base: null });

const stopped = (box: ReturnType<typeof scratchBox>) => ({
  ...statusFor(box),
  state: 'stopped' as const,
  reportedState: 'stopped',
});

const contextFor = (
  statuses: Array<ReturnType<typeof statusFor>>,
  lock: Lock = LOCK,
): CommandContext => {
  const backend: Smolvm = {
    ...makeBackend(statuses, []),
    delete: (name) => {
      deleted.push(name);
    },
  };
  return {
    scratch: true,
    commands: [],
    lock,
    dispatch: () => 0,
    openHost: () => ({ home, backend, lock }),
    replace: () => 0,
  };
};

const rm = (argv: Array<string>, context: CommandContext): number =>
  removeCommand.run(parseArgs(argv, { command: 'rm', flags: removeCommand.flags }), context);

const archived = (): Array<string> => {
  const archive = join(home, 'workspaces');
  return readdirSync(archive, { recursive: true })
    .map(String)
    .filter((entry) => /archive\/[^/]+$/u.test(entry));
};

describe('removeCommand usage', () => {
  it('asks for box names when none are given', () => {
    expect(() => rm([], contextFor([]))).toThrow(
      new UsageError('Name the boxes to delete: abx rm <box>... [--force].'),
    );
    expect(() => rm(['--force'], contextFor([]))).toThrow(UsageError);
  });

  it('rejects an invalid box name as a usage error before touching the host', () => {
    const context = {
      ...contextFor([]),
      openHost: () => expect.unreachable('rm opened the host for an invalid name.'),
    };
    expect(() => rm(['Not A Name'], context)).toThrow(UsageError);
    expect(() => rm(['Not A Name'], context)).toThrow('Invalid box name "Not A Name".');
  });

  it('rejects an unknown option', () => {
    expect(() => rm(['--bogus', 'a'], contextFor([]))).toThrow(UsageError);
  });
});

describe('removeCommand', () => {
  it('fails for a box the scratch directory does not have', () => {
    expect(() => rm(['nope'], contextFor([]))).toThrow(
      'No managed box has that name in this scratch directory.',
    );
    expect(deleted).toEqual([]);
  });

  it('deletes a stopped box and archives its host state', () => {
    const box = scratchBox('spike');
    expect(rm(['spike'], contextFor([stopped(box)]))).toBe(0);
    expect(deleted).toEqual([statusFor(box).name]);
    expect(readBox(home, REPO_ID, 'spike')).toBeUndefined();
    expect(archived()).toHaveLength(1);
  });

  it('deletes the confirmed box while its UUID matches', () => {
    const box = scratchBox('spike');
    const context: CommandContext = {
      ...contextFor([stopped(box)]),
      boxConstraint: { kind: 'remove', boxId: box.id },
    };
    expect(rm(['spike'], context)).toBe(0);
    expect(deleted).toEqual([statusFor(box).name]);
    expect(readBox(home, REPO_ID, 'spike')).toBeUndefined();
  });

  it.each([false, true])(
    'refuses a stale confirmation after locking (replacement=%s)',
    (replace) => {
      const box = scratchBox('spike');
      const replacement = { ...makeBox(box.name), base: null };
      const statuses: Array<ReturnType<typeof statusFor>> = [];
      const lock: Lock = {
        ...LOCK,
        acquire: (path) => {
          if (path.endsWith('/spike.lock')) {
            archiveBox(home, box);
            if (replace) {
              statuses.push(stopped(storeBox(home, replacement)));
            }
          }

          return LOCK.acquire(path);
        },
      };
      const context: CommandContext = {
        ...contextFor(statuses, lock),
        boxConstraint: { kind: 'remove', boxId: box.id },
      };
      expect(() => rm(['spike', '--force'], context)).toThrow(
        replace ? 'was replaced' : 'No managed box has that name',
      );
      expect(deleted).toEqual([]);
      expect(archived()).toHaveLength(1);
      expect(readBox(home, REPO_ID, box.name)?.id).toBe(replace ? replacement.id : undefined);
    },
  );

  it('prints the archive path of the transcripts on a terminal only', () => {
    const box = scratchBox('spike');
    expect(rm(['spike'], contextFor([stopped(box)]))).toBe(0);
    expect(printed).toEqual([]);

    const other = scratchBox('other');
    const isatty = vi.spyOn(tty, 'isatty').mockReturnValue(true);
    restore.push(() => isatty.mockRestore());
    expect(rm(['other'], contextFor([stopped(other)]))).toBe(0);
    const text = printed.join('\n');
    expect(text).toContain('Deleted other. Its transcripts remain in ');
    expect(text).toContain(join('archive', `other-${other.id.slice(0, 8)}`, 'transcripts'));
  });

  it('refuses a running box without --force and keeps it', () => {
    const box = scratchBox('busy');
    expect(() => rm(['busy'], contextFor([statusFor(box)]))).toThrow(
      'Box busy is running. Stop it with abx --no-git stop busy first, or use ' +
        'abx --no-git rm busy --force to stop and remove it.',
    );
    expect(deleted).toEqual([]);
    expect(readBox(home, REPO_ID, 'busy')).toBeDefined();
  });

  it('refuses a box whose machine is missing unless forced, then archives its host state', () => {
    scratchBox('ghost');
    expect(() => rm(['ghost'], contextFor([]))).toThrow(
      /^Machine .+ of box ghost is missing, so its guest commits cannot be checked\./u,
    );
    expect(readBox(home, REPO_ID, 'ghost')).toBeDefined();

    expect(rm(['ghost', '--force'], contextFor([]))).toBe(0);
    expect(deleted).toEqual([]);
    expect(readBox(home, REPO_ID, 'ghost')).toBeUndefined();
    expect(archived()).toHaveLength(1);
  });

  it('reports the failures of several boxes and still deletes the others', () => {
    const first = scratchBox('first');
    scratchBox('ghost');
    const last = scratchBox('last');
    const context = contextFor([stopped(first), stopped(last)]);
    expect(() => rm(['first', 'ghost', 'last'], context)).toThrow('Could not delete 1 of 3 boxes.');
    expect(deleted).toEqual([statusFor(first).name, statusFor(last).name]);
    expect(readBox(home, REPO_ID, 'ghost')).toBeDefined();
    expect(errors.join('\n')).toContain('ghost: Machine ');
  });

  it('counts every failed box in the partial failure message', () => {
    scratchBox('one');
    scratchBox('two');
    expect(() => rm(['one', 'two'], contextFor([]))).toThrow('Could not delete 2 of 2 boxes.');
  });

  it('rethrows the original error when a single box fails', () => {
    scratchBox('ghost');
    expect(() => rm(['ghost'], contextFor([]))).toThrow(/^Machine .+ of box ghost is missing/u);
  });
});

describe('removeCommand --json and --if-exists', () => {
  it('prints the removed box and is repeatable with --if-exists', () => {
    const box = scratchBox('spike');
    const context = contextFor([stopped(box)]);
    expect(rm(['spike', '--json'], context)).toBe(0);
    const workspace = join(home, 'workspaces');
    expect(parseJsonOutput(printed.join('\n'))).toEqual({
      removed: [
        {
          name: 'spike',
          id: box.id,
          archive: expect.stringContaining(workspace),
          transcripts: expect.stringMatching(/\/transcripts$/u),
          machine: 'deleted',
        },
      ],
      absent: [],
      failed: [],
    });

    printed = [];
    expect(rm(['spike', '--if-exists', '--json'], context)).toBe(0);
    expect(parseJsonOutput(printed.join('\n'))).toEqual({
      removed: [],
      absent: ['spike'],
      failed: [],
    });
    expect(deleted).toEqual([statusFor(box).name]);
  });

  it('still fails with no-box for a missing box without --if-exists', () => {
    expect(() => rm(['nope', '--json'], contextFor([]))).toThrow(
      'No managed box has that name in this scratch directory.',
    );
    expect(printed).toEqual([]);
  });

  it('reports a missing machine as "missing"', () => {
    scratchBox('ghost');
    expect(rm(['ghost', '--force', '--json'], contextFor([]))).toBe(0);
    expect(parseJsonOutput(printed.join('\n'))).toMatchObject({
      removed: [{ name: 'ghost', machine: 'missing' }],
    });
  });

  it('prints partial results with classified failures and exits 1 without throwing', () => {
    const first = scratchBox('first');
    scratchBox('ghost');
    const context = contextFor([stopped(first)]);
    expect(rm(['first', 'ghost', 'gone', '--if-exists', '--json'], context)).toBe(1);
    const result = parseJsonOutput(printed.join('\n'));
    expect(result).toMatchObject({
      removed: [{ name: 'first', machine: 'deleted' }],
      absent: ['gone'],
      failed: [{ name: 'ghost', error: { code: 'machine-missing', retryable: false } }],
    });
  });
});

describe('removeCommand --workspace', () => {
  const ORPHAN_WORKSPACE_ID = 'c9e7bfe9-728c-4b4f-bdb0-ae917f05f3e2';
  const ORPHAN_SHORT_ID = 'c9e7bfe9';

  it('deletes a box from an unlinked or missing-folder workspace by short id without relinking', () => {
    const missingFolder = join(root, 'deleted-project');
    registerWorkspace(home, missingFolder, 'scratch', ORPHAN_WORKSPACE_ID);
    const orphan = storeBox(home, {
      ...makeBox('old-box'),
      workspaceId: ORPHAN_WORKSPACE_ID,
      workspacePath: missingFolder,
      base: null,
    });
    const current = scratchBox('keep-me');
    const context = { ...contextFor([stopped(orphan), stopped(current)]), scratch: false };
    expect(rm(['old-box', '--workspace', ORPHAN_SHORT_ID, '--json'], context)).toBe(0);
    expect(parseJsonOutput(printed.join('\n'))).toMatchObject({
      removed: [{ name: 'old-box', id: orphan.id, machine: 'deleted' }],
      absent: [],
      failed: [],
    });
    expect(readBox(home, ORPHAN_WORKSPACE_ID, 'old-box')).toBeUndefined();
    expect(readBox(home, REPO_ID, 'keep-me')).toBeDefined();
    expect(deleted).toEqual([statusFor(orphan).name]);
  });

  it('rejects combining --workspace with --no-git', () => {
    expect(() =>
      rm(['old-box', '--workspace', ORPHAN_WORKSPACE_ID], { ...contextFor([]), scratch: true }),
    ).toThrow(new UsageError('Choose --no-git or --workspace.'));
  });
});
