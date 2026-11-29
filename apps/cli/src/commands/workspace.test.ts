import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { Command, CommandContext } from './command.ts';
import type { JsonValue } from './json.fixture.ts';

import { storeBox } from '../boxes/state.fixture.ts';
import { makeBox } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { shortId } from '../workspaces/link.ts';
import { readMarker } from '../workspaces/marker.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { UsageError } from './usage-error.ts';
import { workspaceCommand } from './workspace.ts';

const unavailable = (): never => {
  throw new Error('The workspace commands used a host service they do not need.');
};

const CONTEXT: CommandContext = {
  scratch: true,
  lock: LOCK,
  commands: [],
  dispatch: unavailable,
  openHost: unavailable,
  replace: unavailable,
};

let root: string;
let home: string;
let here: string;
let originalCwd: string;
let originalHome: string | undefined;
let output: Array<string>;
let restoreLog: () => void;

beforeEach(() => {
  originalCwd = process.cwd();
  originalHome = process.env.ABX_HOME;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-workspace-command-')));
  home = join(root, 'abx-home');
  here = join(root, 'project');
  mkdirSync(here);
  process.env.ABX_HOME = home;
  openHome();
  process.chdir(here);
  output = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    output.push(String(line));
  });
  restoreLog = () => log.mockRestore();
});

afterEach(() => {
  restoreLog();
  process.chdir(originalCwd);
  if (originalHome === undefined) {
    delete process.env.ABX_HOME;
  } else {
    process.env.ABX_HOME = originalHome;
  }

  rmSync(root, { recursive: true, force: true });
});

const subcommand = (name: string): Command =>
  workspaceCommand.subcommands?.find((entry) => entry.name === name) ?? expect.unreachable();

const run = (command: Command, argv: Array<string>): number =>
  command.run(
    parseArgs(argv, { command: `workspace ${command.name}`, flags: command.flags }),
    CONTEXT,
  );

const json = (command: Command): JsonValue => {
  output = [];
  expect(run(command, ['--json'])).toBe(0);
  return parseJsonOutput(output.join('\n'));
};

describe('abx workspace', () => {
  it('reports a folder without a marker as having no workspace yet', () => {
    expect(json(workspaceCommand)).toEqual({
      id: null,
      kind: 'scratch',
      name: 'project',
      folder: here,
      registered: false,
      recordedPath: null,
      directory: null,
      boxes: { live: 0, archived: 0 },
    });
  });

  it('reports the registered workspace and its box counts', () => {
    const id = registerWorkspace(home, here, 'scratch');
    storeBox(home, { ...makeBox('one'), workspaceId: id, base: null });
    const current = json(workspaceCommand);
    expect(current).toMatchObject({
      id,
      kind: 'scratch',
      folder: here,
      registered: true,
      recordedPath: here,
      boxes: { live: 1, archived: 0 },
      directory: expect.stringMatching(/\/workspaces\/project-[a-f0-9]{8}$/u),
    });
  });

  it('rejects an unknown subcommand as a usage error', () => {
    expect(() => run(workspaceCommand, ['lnk'])).toThrow(UsageError);
    expect(() => run(workspaceCommand, ['lnk'])).toThrow('Did you mean link?');
  });
});

describe('abx workspace ls', () => {
  it('lists each workspace with its status and counts', () => {
    const id = registerWorkspace(home, here, 'scratch');
    storeBox(home, { ...makeBox('one'), workspaceId: id, base: null });
    const gone = registerWorkspace(home, join(root, 'gone'), 'scratch');
    rmSync(join(root, 'gone'), { recursive: true });
    mkdirSync(join(home, 'workspaces', 'broken-00000000', 'boxes'), { recursive: true });

    const listing = json(subcommand('ls'));
    expect(listing).toEqual({ workspaces: expect.any(Array) });
    const workspaces = Object.values(listing ?? {}).flat();
    expect(workspaces).toHaveLength(3);
    expect(workspaces).toContainEqual(
      expect.objectContaining({
        id,
        name: 'project',
        kind: 'scratch',
        path: here,
        status: 'ok',
        boxes: { live: 1, archived: 0 },
        message: null,
      }),
    );
    expect(workspaces).toContainEqual(
      expect.objectContaining({ id: gone, status: 'missing-folder' }),
    );
    expect(workspaces).toContainEqual(
      expect.objectContaining({ id: null, status: 'damaged', message: expect.any(String) }),
    );

    output = [];
    expect(run(subcommand('ls'), [])).toBe(0);
    expect(output).toContain(['project', 'scratch', '1', '0', 'ok', shortId(id), here].join('\t'));
  });
});

describe('abx workspace link and new', () => {
  it('links a folder to a workspace by name and gives it a new one again', () => {
    const id = registerWorkspace(home, join(root, 'old'), 'scratch');
    storeBox(home, { ...makeBox('one'), workspaceId: id, base: null });
    rmSync(join(root, 'old'), { recursive: true });

    expect(run(subcommand('link'), ['old'])).toBe(0);
    expect(readMarker(join(here, '.abx'))).toBe(id);
    expect(output.at(-1)).toContain('with 1 live box.');

    expect(() => run(subcommand('new'), [])).toThrow('Pass --force to continue');
    expect(run(subcommand('new'), ['--force'])).toBe(0);
    expect(readMarker(join(here, '.abx'))).not.toBe(id);
  });

  it('prints the linked and the new workspace with --json', () => {
    const id = registerWorkspace(home, join(root, 'old'), 'scratch');
    storeBox(home, { ...makeBox('one'), workspaceId: id, base: null });
    rmSync(join(root, 'old'), { recursive: true });

    output = [];
    expect(run(subcommand('link'), ['old', '--json'])).toBe(0);
    expect(parseJsonOutput(output.join('\n'))).toEqual({
      id,
      path: here,
      boxes: { live: 1, archived: 0 },
    });

    output = [];
    expect(run(subcommand('new'), ['--force', '--json'])).toBe(0);
    const created = parseJsonOutput(output.join('\n'));
    expect(created).toEqual({
      id: readMarker(join(here, '.abx')),
      path: here,
      boxes: { live: 0, archived: 0 },
    });
  });

  it('requires a target for link', () => {
    expect(() => run(subcommand('link'), [])).toThrow(UsageError);
  });
});
