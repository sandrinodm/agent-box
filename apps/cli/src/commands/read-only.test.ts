import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { Command, CommandContext } from './command.ts';

import { hostHome } from '../boxes/host.ts';
import { makeBackend, REPO_ID } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { redirectProgress } from '../output/progress.ts';
import { fixturePlatform } from '../platform/platform.fixture.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { GLOBAL_FLAGS } from './command.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { listCommand } from './ls.ts';
import { shellCommand } from './shell.ts';
import { statusCommand } from './status.ts';
import { stopCommand } from './stop.ts';
import { workspaceCommand } from './workspace.ts';

type SavedEnv = {
  ABX_HOME: string | undefined;
  ABX_SMOLVM: string | undefined;
};

let root: string;
let home: string;
let here: string;
let saved: SavedEnv;
let originalCwd: string;
let output: Array<string>;
let restore: Array<() => void>;

beforeEach(() => {
  originalCwd = process.cwd();
  saved = { ABX_HOME: process.env.ABX_HOME, ABX_SMOLVM: process.env.ABX_SMOLVM };
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-read-only-')));
  home = join(root, 'abx-home');
  here = join(root, 'project');
  mkdirSync(here);
  process.env.ABX_HOME = home;
  process.env.ABX_SMOLVM = join(root, 'missing-smolvm');
  process.chdir(here);
  output = [];
  redirectProgress({ interactive: () => false });
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    output.push(String(line));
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
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  rmSync(root, { recursive: true, force: true });
});

const CONTEXT: CommandContext = {
  scratch: true,
  commands: [],
  lock: LOCK,
  dispatch: () => 0,
  openHost: (options) => ({ home: hostHome(options), backend: makeBackend([], []), lock: LOCK }),
  replace: () => 0,
};

const run = (
  command: Command,
  argv: Array<string>,
  scratch = true,
  platform?: CommandContext['platform'],
): number => {
  const context = { ...CONTEXT, scratch };
  if (platform !== undefined) {
    context.platform = platform;
  }

  return command.run(
    parseArgs(argv, {
      command: command.name,
      flags: [...command.flags, ...GLOBAL_FLAGS],
      rest: command.rest ?? false,
    }),
    context,
  );
};

/**
 * Asserts that nothing was written: no home with a layout marker or lock, no workspace marker.
 */
const expectNoWrites = (): void => {
  expect(existsSync(home)).toBe(false);
  expect(readdirSync(here)).toEqual([]);
};

describe('read-only commands on a fresh home', () => {
  it('ls lists nothing and writes nothing', () => {
    expect(run(listCommand, ['--json'])).toBe(0);
    expect(run(listCommand, ['--all', '--json'], false)).toBe(0);
    output = output.slice(0, 1);
    expect(parseJsonOutput(output.join('\n'))).toEqual({ boxes: [] });
    expectNoWrites();
  });

  it('status reports readiness and writes nothing', () => {
    const platform = fixturePlatform('darwin', 'arm64', 501, {
      backend: () => ({
        binary: null,
        version: null,
        supported: false,
        error: 'smolvm not found',
      }),
    });
    expect(run(statusCommand, ['--json'], true, platform)).toBe(0);
    const status = parseJsonOutput(output.join('\n'));
    expect(status).toMatchObject({
      home: { path: home, layout: null, exists: false },
      backend: { binary: null, version: null, supported: false, error: expect.any(String) },
      image: { present: false },
      workspace: { id: null, kind: 'scratch', folder: here, registered: false },
      next: [{ argv: [], reason: expect.stringContaining('SHA-256'), needsTerminal: false }],
    });
    output = [];
    expect(run(statusCommand, [], true, platform)).toBe(0);
    expect(output.join('\n')).toContain('requirement\tsmolvm: missing: ');
    expectNoWrites();
  });

  it.each([
    ['ready Mac', 'darwin', 'arm64', 501, false],
    ['Linux with sqlite3 missing', 'linux', 'arm64', 1500, true],
    ['Linux x64', 'linux', 'x64', 1500, false],
    ['Linux root', 'linux', 'arm64', 0, true],
  ] as const)('prints text status for %s', (_name, os, arch, euid, missingSqlite) => {
    const platform = fixturePlatform(os, arch, euid, {
      executable: (path) => !missingSqlite || path !== '/usr/bin/sqlite3',
    });
    expect(run(statusCommand, [], true, platform)).toBe(0);
    expect(output.join('\n').replaceAll(root, '/fixture')).toMatchSnapshot();
    expectNoWrites();
  });

  it('reports unsafe smolvm and host tools with a manual repair step', () => {
    const error = 'Unsafe executable path: /usr/lib/cargo (writable by group or others)';
    const platform = fixturePlatform('linux', 'x64', 1500, {
      backend: () => ({
        binary: '/fixture/.local/bin/smolvm',
        version: null,
        supported: false,
        unsafe: true,
        error,
      }),
      executable: (path) => {
        if (path === '/usr/bin/timeout') {
          throw new Error(error);
        }

        return true;
      },
    });
    expect(run(statusCommand, [], true, platform)).toBe(0);
    const report = output.join('\n');
    for (const name of ['smolvm', 'timeout']) {
      expect(report).toContain(name + ': unsafe: ' + error);
    }

    expect(report).toContain('Repair the reported path');
    expect(report).not.toContain('Download');
    output = [];
    expect(run(statusCommand, ['--json'], true, platform)).toBe(0);
    expect(parseJsonOutput(output.join('\n'))).toMatchObject({
      requirements: expect.arrayContaining([
        expect.objectContaining({ name: 'smolvm', ok: false, unsafe: true, detail: error }),
      ]),
      next: [{ argv: [], needsTerminal: false, reason: expect.stringContaining('Repair') }],
    });
    expectNoWrites();
  });

  it('workspace shows the folder and writes nothing', () => {
    expect(run(workspaceCommand, ['--json'])).toBe(0);
    expect(parseJsonOutput(output.join('\n'))).toMatchObject({ id: null, registered: false });
    expectNoWrites();
  });

  it('stop of a missing box fails with no-box and writes nothing', () => {
    expect(() => run(stopCommand, ['nope'])).toThrow('No managed box has that name');
    expect(run(stopCommand, ['nope', '--if-exists', '--json'])).toBe(0);
    expect(run(stopCommand, ['--all', '--json'], false)).toBe(0);
    expectNoWrites();
  });

  it('writes no home for a folder whose marker outlived its home', () => {
    openHome();
    registerWorkspace(home, here, 'scratch', REPO_ID);
    rmSync(home, { recursive: true, force: true });
    const marker = readdirSync(here);
    expect(run(listCommand, ['--json'])).toBe(0);
    expect(run(listCommand, ['--all', '--json'], false)).toBe(0);
    expect(run(statusCommand, ['--json'])).toBe(0);
    expect(run(workspaceCommand, ['--json'])).toBe(0);
    expect(run(stopCommand, ['nope', '--if-exists'])).toBe(0);
    expect(run(stopCommand, ['--all', '--json'], false)).toBe(0);
    expect(() => run(shellCommand, ['task', '--no-create', '--', 'true'])).toThrow(
      'Box task does not exist',
    );
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(here)).toEqual(marker);
  });

  it('a failed shell launch writes nothing', () => {
    expect(() => run(shellCommand, ['--', 'true'])).toThrow('No offline base template');
    expect(() => run(shellCommand, ['task', '--no-create', '--', 'true'])).toThrow(
      'Box task does not exist',
    );
    expectNoWrites();
  });
});
