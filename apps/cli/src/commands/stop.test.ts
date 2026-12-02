import type { FakeStatus } from '@agent-box/smolvm/testing';

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Stop } from '../boxes/stop.fixture.ts';
import type { CommandContext } from './command.ts';

import { machineName } from '../boxes/machine.ts';
import { storeBox, writeRawBox } from '../boxes/state.fixture.ts';
import { LOCK, makeBackend, makeBox, REPO_ID, statusFor } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { classify } from '../output/errors.ts';
import { redirectProgress } from '../output/progress.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { stopAllBoxes, stopCommand } from './stop.ts';

describe('stop --all', () => {
  it('stops healthy boxes and reports unreadable or mismatched state individually', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-stop-'));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      registerWorkspace(home, join(home, 'repo'), 'git', REPO_ID);
      writeRawBox(home, { workspaceId: REPO_ID, name: 'corrupt' }, '{');
      const healthy = storeBox(home, makeBox('healthy'));
      const wrong = storeBox(home, makeBox('wrong'));
      const incorrect = statusFor(wrong);
      incorrect.labels['agent-box.base'] = 'different';
      const calls: Array<Stop> = [];
      const backend = makeBackend([statusFor(healthy), incorrect], calls);
      const host = { home, backend, lock: LOCK };
      expect(() => stopAllBoxes(host, true)).toThrow('Could not stop 2');
      expect(calls).toEqual([{ name: machineName(healthy), force: false }]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Could not stop corrupt'));
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Could not stop wrong'));
    } finally {
      stderr.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('stop --json and --if-exists', () => {
  it('reports stopped, then already-stopped when stopped again', () => {
    withHome((home, printed) => {
      const box = storeBox(home, { ...makeBox('task'), base: null });
      const calls: Array<Stop> = [];
      expect(run(['task', '--force', '--json'], contextFor(home, [statusFor(box)], calls))).toBe(0);
      expect(parseJsonOutput(printed.join('\n'))).toEqual({
        results: [{ name: 'task', id: box.id, result: 'stopped' }],
        failed: [],
      });
      printed.length = 0;
      const stopped = { ...statusFor(box), state: 'stopped' as const, reportedState: 'stopped' };
      expect(run(['task', '--json'], contextFor(home, [stopped], calls))).toBe(0);
      expect(parseJsonOutput(printed.join('\n'))).toEqual({
        results: [{ name: 'task', id: box.id, result: 'already-stopped' }],
        failed: [],
      });
      expect(calls).toHaveLength(1);
    });
  });

  it('reports a missing box as absent with --if-exists and fails with no-box without it', () => {
    withHome((home, printed) => {
      const context = contextFor(home, [], []);
      let thrown: unknown;
      try {
        run(['nope', '--json'], context);
      } catch (error) {
        thrown = error;
      }

      expect(classify(thrown).code).toBe('no-box');
      expect(run(['nope', '--if-exists', '--json'], context)).toBe(0);
      expect(parseJsonOutput(printed.join('\n'))).toEqual({
        results: [{ name: 'nope', id: null, result: 'absent' }],
        failed: [],
      });
    });
  });

  it('prints partial results for --all and exits 1', () => {
    withHome((home, printed) => {
      writeRawBox(home, { workspaceId: REPO_ID, name: 'corrupt' }, '{');
      const healthy = storeBox(home, { ...makeBox('healthy'), base: null });
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const context = contextFor(home, [statusFor(healthy)], []);
        expect(run(['--all', '--force', '--json'], { ...context, scratch: false })).toBe(1);
      } finally {
        stderr.mockRestore();
      }

      expect(parseJsonOutput(printed.join('\n'))).toMatchObject({
        results: [{ name: 'healthy', result: 'stopped' }],
        failed: [{ name: 'corrupt', error: { code: 'internal' } }],
      });
    });
  });
});

describe('stop --workspace', () => {
  const ORPHAN_WORKSPACE_ID = 'c9e7bfe9-728c-4b4f-bdb0-ae917f05f3e2';
  const ORPHAN_SHORT_ID = 'c9e7bfe9';

  it('stops a box in another workspace by short id without relinking', () => {
    withHome((home, printed) => {
      const missingFolder = join(home, 'deleted-project');
      registerWorkspace(home, missingFolder, 'scratch', ORPHAN_WORKSPACE_ID);
      const orphan = storeBox(home, {
        ...makeBox('orphan-task'),
        workspaceId: ORPHAN_WORKSPACE_ID,
        workspacePath: missingFolder,
        base: null,
      });
      const calls: Array<Stop> = [];
      const context = { ...contextFor(home, [statusFor(orphan)], calls), scratch: false };
      expect(
        run(['orphan-task', '--workspace', ORPHAN_SHORT_ID, '--force', '--json'], context),
      ).toBe(0);
      expect(parseJsonOutput(printed.join('\n'))).toEqual({
        results: [{ name: 'orphan-task', id: orphan.id, result: 'stopped' }],
        failed: [],
      });
      expect(calls).toEqual([{ name: machineName(orphan), force: false }]);
    });
  });

  it('rejects combining --workspace with --all or --no-git', () => {
    withHome((home) => {
      const context = contextFor(home, [], []);
      expect(() =>
        run(['--all', '--workspace', ORPHAN_SHORT_ID], { ...context, scratch: false }),
      ).toThrow('Choose --all or --workspace.');
      expect(() =>
        run(['task', '--workspace', ORPHAN_SHORT_ID], { ...context, scratch: true }),
      ).toThrow('Choose --no-git or --workspace.');
    });
  });
});

const run = (argv: Array<string>, context: CommandContext): number =>
  stopCommand.run(parseArgs(argv, { command: 'stop', flags: stopCommand.flags }), context);

const withHome = (test: (home: string, printed: Array<string>) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-stop-command-')));
  const home = join(root, 'abx-home');
  const here = join(root, 'project');
  mkdirSync(here);
  const cwd = process.cwd();
  const saved = process.env.ABX_HOME;
  process.env.ABX_HOME = home;
  openHome();
  process.chdir(here);
  registerWorkspace(home, here, 'scratch', REPO_ID);
  const printed: Array<string> = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
  redirectProgress({ interactive: () => false });
  try {
    test(home, printed);
  } finally {
    log.mockRestore();
    redirectProgress();
    process.chdir(cwd);
    if (saved === undefined) {
      delete process.env.ABX_HOME;
    } else {
      process.env.ABX_HOME = saved;
    }

    rmSync(root, { recursive: true, force: true });
  }
};

const contextFor = (
  home: string,
  statuses: Array<FakeStatus>,
  calls: Array<Stop>,
): CommandContext => ({
  scratch: true,
  commands: [],
  lock: LOCK,
  dispatch: () => 0,
  openHost: () => ({ home, backend: makeBackend(statuses, calls), lock: LOCK }),
  replace: () => 0,
});
