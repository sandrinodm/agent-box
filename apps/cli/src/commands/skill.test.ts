import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { Command, CommandContext } from './command.ts';
import type { JsonValue } from './json.fixture.ts';

import { getAgent } from '../agents.ts';
import { ABX_SKILL } from '../generated/skill.gen.ts';
import { ERROR_CODES } from '../output/cli-error.ts';
import { findCommand, GLOBAL_FLAGS } from './command.ts';
import { parseArgs } from './flags.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { COMMANDS } from './registry.ts';
import { skillCommand } from './skill.ts';
import { UsageError } from './usage-error.ts';

const SKILL_SOURCE = resolve(import.meta.dirname, '../../../../skills/abx/SKILL.md');

const unavailable = (): never => {
  throw new Error('The skill command used a host service it does not need.');
};

const CONTEXT: CommandContext = {
  commands: COMMANDS,
  lock: { acquire: unavailable, release: unavailable },
  dispatch: unavailable,
  openHost: unavailable,
  replace: unavailable,
};

const install: Command =
  skillCommand.subcommands?.find((entry) => entry.name === 'install') ?? expect.unreachable();

const runInstall = (argv: Array<string>): number =>
  install.run(parseArgs(argv, { command: 'skill install', flags: install.flags }), CONTEXT);

/**
 * Runs `abx skill install` and parses what it printed on stdout.
 */
const installJson = (argv: Array<string>): JsonValue => {
  const lines: Array<string> = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    expect(runInstall([...argv, '--json'])).toBe(0);
  } finally {
    log.mockRestore();
  }

  return parseJsonOutput(lines.join('\n'));
};

/**
 * Every `abx ...` command line in the skill: inline code spans and lines of fenced blocks.
 */
const skillCommandLines = (markdown: string): Array<string> => {
  const fenced = [...markdown.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((match) =>
    (match[1] ?? '').split('\n'),
  );
  const inline = [...markdown.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] ?? '');
  return [...fenced, ...inline].flatMap((line) => {
    const command = line.trim().replace(/^(?:[A-Z_]+=\S*\s+)+/, '');
    return command.startsWith('abx ') ? [command] : [];
  });
};

/**
 * Resolves a skill command line against the registry the way dispatch does and returns its
 * problems: an unknown command, agent or subcommand, or options the command's parser rejects.
 */
const checkCommandLine = (line: string): Array<string> => {
  const words = line.split(/\s+/).slice(1);
  const separator = words.indexOf('--');
  const host = separator === -1 ? words : words.slice(0, separator);
  const [verb, ...rest] = host;
  const command = verb === undefined ? undefined : findCommand(COMMANDS, verb);
  if (command === undefined) {
    return [`unknown command in ${line}`];
  }

  const first = rest.find((word) => !word.startsWith('-'));
  if (verb === 'run' && getAgent(first ?? '') === undefined) {
    return [`unknown agent in ${line}`];
  }

  let target: Command = command;
  let args = rest;
  if (command.subcommands !== undefined && first !== undefined) {
    const sub = command.subcommands.find((entry) => entry.name === first);
    if (sub === undefined) {
      return [`unknown subcommand in ${line}`];
    }

    target = sub;
    args = rest.filter((word) => word !== first);
  }

  const tail = separator === -1 ? [] : words.slice(separator);
  try {
    parseArgs([...args.filter((word) => word !== '--help'), ...tail], {
      command: line,
      flags: [...target.flags, ...GLOBAL_FLAGS],
      rest: target.rest ?? false,
    });
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }

  return [];
};

/**
 * Hyphenated code spans in the skill that are not error codes.
 */
const NOT_ERROR_CODES = new Set(['already-landed', 'oauth-token']);

/**
 * Every long option some command or subcommand accepts, plus `--help`.
 */
const knownOptions = (): Set<string> => {
  const known = new Set(['--help', ...GLOBAL_FLAGS.map((entry) => entry.name)]);
  const commands: Array<Command> = [...COMMANDS];
  for (const command of COMMANDS) {
    commands.push(...(command.subcommands ?? []));
  }

  for (const command of commands) {
    for (const entry of command.flags) {
      known.add(entry.name);
    }
  }

  return known;
};

describe('the abx skill', () => {
  it('embeds the current skills/abx/SKILL.md', () => {
    expect(ABX_SKILL).toBe(readFileSync(SKILL_SOURCE, 'utf8'));
  });

  it('names only commands and options abx accepts', () => {
    const lines = skillCommandLines(ABX_SKILL);
    expect(lines.length).toBeGreaterThan(10);
    expect(lines).toContain('abx land fix-auth --json');
    expect(lines.flatMap(checkCommandLine)).toEqual([]);
  });

  it('names only options some command accepts anywhere in the text', () => {
    const known = knownOptions();
    const host = ABX_SKILL.split('\n')
      .map((line) => line.replace(/ -- .*$/, ''))
      .join('\n');
    const options = [...host.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((match) => match[0]);
    expect(options.length).toBeGreaterThan(10);
    expect(options.filter((option) => !known.has(option))).toEqual([]);
  });

  it('rejects command lines abx would reject', () => {
    expect(checkCommandLine('abx auth nonexistent')).toEqual([
      'unknown subcommand in abx auth nonexistent',
    ]);
    expect(checkCommandLine('abx run imaginary fix-auth')).toEqual([
      'unknown agent in abx run imaginary fix-auth',
    ]);
    expect(checkCommandLine('abx claude fix-auth --json')).toHaveLength(1);
    expect(checkCommandLine('abx rm fix-auth --if-exist')).toHaveLength(1);
    expect(checkCommandLine('abx land fix-auth -- x')).toHaveLength(1);
    expect(checkCommandLine('abx bogus')).toEqual(['unknown command in abx bogus']);
    expect(checkCommandLine('abx shell <box> --no-create --no-tty -- <agent> --help')).toEqual([]);
    expect(checkCommandLine('abx image build --rebuild claude --json')).toEqual([]);
  });

  it('names only error codes abx reports', () => {
    const options = knownOptions();
    const codes = [...ABX_SKILL.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].flatMap((match) => {
      const word = match[1] ?? '';
      return options.has(`--${word}`) ? [] : [word];
    });
    const known = new Set<string>(ERROR_CODES.map((entry) => entry.code));
    const unknown = codes.filter((code) => !known.has(code) && !NOT_ERROR_CODES.has(code));
    expect(codes.length).toBeGreaterThan(10);
    expect(unknown).toEqual([]);
  });

  it('is a model-invoked skill whose name matches its install folder', () => {
    expect(ABX_SKILL).toMatch(/^---\nname: abx\ndescription: \S.*\n---\n/);
  });
});

describe('abx skill', () => {
  it('prints the skill', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(
        skillCommand.run(parseArgs([], { command: 'skill', flags: skillCommand.flags }), CONTEXT),
      ).toBe(0);
      expect(log).toHaveBeenCalledWith(ABX_SKILL.trimEnd());
    } finally {
      log.mockRestore();
    }
  });

  it('rejects an unknown subcommand with a suggestion', () => {
    expect(() =>
      skillCommand.run(
        parseArgs(['instal'], { command: 'skill', flags: skillCommand.flags }),
        CONTEXT,
      ),
    ).toThrow(/Did you mean install\?/);
  });
});

describe('abx skill install', () => {
  let root: string;
  let saved: Record<'CLAUDE_CONFIG_DIR' | 'CODEX_HOME', string | undefined>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'abx-skill-command-'));
    saved = {
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    process.env.CODEX_HOME = join(root, 'codex');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    rmSync(root, { recursive: true, force: true });
  });

  it('installs for Claude Code by default and reports unchanged on repeat', () => {
    const first = installJson([]);
    expect(first).toEqual({
      installed: [
        { agent: 'claude', path: join(root, 'claude/skills/abx/SKILL.md'), result: 'created' },
      ],
      failed: [],
    });
    expect(readFileSync(join(root, 'claude/skills/abx/SKILL.md'), 'utf8')).toBe(ABX_SKILL);

    const second = installJson([]);
    expect(second).toMatchObject({ installed: [{ result: 'unchanged' }] });
  });

  it('installs for each named agent once', () => {
    const result = installJson(['--agent', 'codex', '--agent', 'claude', '--agent', 'codex']);
    expect(result).toEqual({
      installed: [
        { agent: 'codex', path: join(root, 'codex/skills/abx/SKILL.md'), result: 'created' },
        { agent: 'claude', path: join(root, 'claude/skills/abx/SKILL.md'), result: 'created' },
      ],
      failed: [],
    });
  });

  it('installs into an explicit directory', () => {
    const result = installJson(['--dir', join(root, 'custom')]);
    expect(result).toEqual({
      installed: [{ agent: null, path: join(root, 'custom/abx/SKILL.md'), result: 'created' }],
      failed: [],
    });
  });

  it('reports a failed agent and still installs the others', () => {
    writeFileSync(join(root, 'codex'), 'not a directory');
    const lines: Array<string> = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(runInstall(['--agent', 'claude', '--agent', 'codex', '--json'])).toBe(1);
    } finally {
      log.mockRestore();
    }

    expect(parseJsonOutput(lines.join('\n'))).toMatchObject({
      installed: [{ agent: 'claude', result: 'created' }],
      failed: [{ agent: 'codex', path: join(root, 'codex/skills/abx/SKILL.md') }],
    });
  });

  it('resolves a relative agent home to an absolute path', () => {
    const cwd = process.cwd();
    process.chdir(root);
    process.env.CLAUDE_CONFIG_DIR = 'relative-claude';
    try {
      expect(installJson([])).toMatchObject({
        installed: [{ path: join(realpathSync(root), 'relative-claude/skills/abx/SKILL.md') }],
      });
    } finally {
      process.chdir(cwd);
    }
  });

  it('rejects --agent with --dir and stray arguments', () => {
    expect(() => runInstall(['--agent', 'claude', '--dir', root])).toThrow(UsageError);
    expect(() => runInstall(['claude'])).toThrow(UsageError);
  });

  it('rejects an agent it does not know', () => {
    expect(() =>
      parseArgs(['--agent', 'cursor'], { command: 'skill install', flags: install.flags }),
    ).toThrow(UsageError);
  });
});
