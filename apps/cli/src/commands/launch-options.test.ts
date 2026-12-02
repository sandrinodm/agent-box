import { describe, expect, it } from 'vite-plus/test';

import type { ParsedArgs } from './flags.ts';

import { reservedNameWarning } from '../boxes/launch.ts';
import { GLOBAL_FLAGS } from './command.ts';
import { parseArgs } from './flags.ts';
import { parseLaunchOptions } from './launch-options.ts';
import { COMMANDS } from './registry.ts';
import { runCommand } from './run.ts';
import { shellCommand } from './shell.ts';
import { UsageError } from './usage-error.ts';

describe('parseLaunchOptions', () => {
  it('passes guest argv through verbatim, including later separators and empty arguments', () => {
    const guest = ['/bin/echo', 'two words', '', '--help', '--', '-s', 'guest'];
    const args = shellArgs(['task', '--no-tty', '--', ...guest]);
    const options = parseLaunchOptions('shell', args, args.positionals, COMMANDS);
    expect(options.name).toBe('task');
    expect(options.noTty).toBe(true);
    expect(options.command).toEqual(guest);
  });

  it('recognizes the session shortcut before separating agent argv', () => {
    const args = runArgs(['-s', 'review', 'task', '--', '--help']);
    const options = parseLaunchOptions('run', args, args.positionals, COMMANDS);
    expect(options.session).toBe('review');
    expect(options.name).toBe('task');
    expect(options.command).toEqual(['--help']);
  });

  it('accepts --flag=value, collects repeatable flags and splits agent lists', () => {
    const args = runArgs([
      '--net=off',
      '--allow',
      'a.test',
      '--allow=b.test',
      '--agents',
      'codex,pi',
    ]);
    const options = parseLaunchOptions('run', args, args.positionals, COMMANDS);
    expect(options.network).toBe('off');
    expect(options.allowedHosts).toEqual(['a.test', 'b.test']);
    expect(options.agents).toEqual(['codex', 'pi']);
  });

  it('rejects an unsafe profile name and names the command for an unsupported flag', () => {
    const profile = runArgs(['test', '--auth-profile', '../outside']);
    expect(() => parseLaunchOptions('run', profile, profile.positionals, COMMANDS)).toThrow(
      UsageError,
    );
    expect(() => shellArgs(['test', '--auth-profile', 'personal'])).toThrow(
      'Unknown option "--auth-profile" for abx shell.',
    );
    expect(() => shellArgs(['--access', 'masked'])).toThrow('for abx shell');
  });

  it('reads --connectors and --no-connectors, and refuses both', () => {
    expect(parseConnectors(['task'])).toBeUndefined();
    expect(parseConnectors(['task', '--connectors'])).toBe(true);
    expect(parseConnectors(['task', '--no-connectors'])).toBe(false);
    expect(() => parseConnectors(['task', '--connectors', '--no-connectors'])).toThrow(
      'Choose --connectors or --no-connectors.',
    );
    expect(() => shellArgs(['--connectors'])).toThrow('for abx shell');
  });

  it('rejects an unknown agent in --agents before opening the host', () => {
    const args = runArgs(['--agents', 'codex,cdx']);
    expect(() => parseLaunchOptions('run', args, args.positionals, COMMANDS)).toThrow(
      'Unknown agent "cdx" in --agents. Did you mean codex?',
    );
  });

  it('lists command, alias and agent names for the new-box warning', () => {
    const args = runArgs(['codex']);
    const options = parseLaunchOptions('run', args, args.positionals, COMMANDS);
    const reserved = options.reservedNames ?? [];
    expect(reservedNameWarning('codex', reserved)).toContain('Creating a box named codex');
    expect(reservedNameWarning('list', reserved)).toContain('abx list');
    expect(reservedNameWarning('fix-auth', reserved)).toBeUndefined();
  });

  it('says which name was rejected', () => {
    const box = shellArgs(['Bad']);
    expect(() => parseLaunchOptions('shell', box, box.positionals, COMMANDS)).toThrow(
      'Invalid box name "Bad".',
    );
    const session = shellArgs(['-s', 'Bad']);
    expect(() => parseLaunchOptions('shell', session, session.positionals, COMMANDS)).toThrow(
      'Invalid session name "Bad".',
    );
  });
});

describe('box creation', () => {
  it('creates a missing box by default and not with --no-create', () => {
    expect(create(['task'], undefined)).toBe(true);
    expect(create(['task', '--no-create'], undefined)).toBe(false);
    expect(create(['task', '--create'], undefined)).toBe(true);
  });

  it('defaults to --no-create under ABX_JSON=1 unless --create is given', () => {
    expect(create(['task'], '1')).toBe(false);
    expect(create(['task', '--create'], '1')).toBe(true);
    expect(create(['task'], '0')).toBe(true);
  });

  it('rejects --create with --no-create', () => {
    expect(() => create(['--create', '--no-create'], undefined)).toThrow(UsageError);
  });
});

function shellArgs(args: Array<string>): ParsedArgs {
  return parseArgs(args, {
    command: 'shell',
    flags: [...shellCommand.flags, ...GLOBAL_FLAGS],
    rest: true,
  });
}

function runArgs(args: Array<string>): ParsedArgs {
  return parseArgs(args, {
    command: 'run',
    flags: [...runCommand.flags, ...GLOBAL_FLAGS],
    rest: true,
  });
}

const create = (argv: Array<string>, json: string | undefined): boolean | undefined => {
  const saved = process.env.ABX_JSON;
  if (json === undefined) {
    delete process.env.ABX_JSON;
  } else {
    process.env.ABX_JSON = json;
  }

  try {
    const args = shellArgs(argv);
    return parseLaunchOptions('shell', args, args.positionals, COMMANDS).create;
  } finally {
    if (saved === undefined) {
      delete process.env.ABX_JSON;
    } else {
      process.env.ABX_JSON = saved;
    }
  }
};

/**
 * Parses `abx run` arguments and returns the connectors choice they make.
 */
function parseConnectors(argv: Array<string>): boolean | undefined {
  const args = runArgs(argv);
  return parseLaunchOptions('run', args, args.positionals, COMMANDS).connectors;
}
