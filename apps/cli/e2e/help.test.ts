import { decodeJson, isRecord } from '@agent-box/agent-api';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { AGENT_NAMES } from '../src/agents.ts';

const binary = join(import.meta.dirname, '../../../build/abx');

// Invalid host settings make accidental VM or state access fail immediately.
const invoke = (...args: Array<string>) => {
  const result = spawnSync(binary, args, {
    cwd: tmpdir(),
    env: {
      ABX_HOME: 'relative',
      ABX_SMOLVM: '/nonexistent/abx-test-smolvm',
      ABX_SMOLVM_STATE_DIR: join(tmpdir(), 'abx-help-engine'),
    },
  });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
};

describe('compiled command help', () => {
  it('makes discovery available before host setup', () => {
    const overview = invoke();
    expect(overview.exitCode).toBe(0);
    expect(overview.stdout.toString()).not.toContain('--agent-mode');
    expect(overview.stdout.toString()).toContain('Start here');
    expect(overview.stdout.toString()).toContain('abx status');
    expect(overview.stdout.toString()).toContain(
      'Exit status: 0 success, 1 failure, 2 usage error.',
    );
    expect(invoke('-h').stdout.toString()).toBe(overview.stdout.toString());
    expect(invoke('--help').stdout.toString()).toBe(overview.stdout.toString());
  });

  it('publishes a deterministic reference for every public command and built-in agent', () => {
    const result = invoke('--agent-mode');
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe('');
    const json = result.stdout.toString();
    expect(invoke('--agent-mode').stdout.toString()).toBe(json);
    const alias = invoke('help', '--json');
    expect(alias.exitCode).toBe(0);
    expect(alias.stdout.toString()).toBe(json);
    expect(alias.stderr.toString()).toBe('');
    const reference = parseReference(json);
    expect(reference.schemaVersion).toBe(5);
    expect(reference.version).toMatch(/^\d+\.\d+\.\d+/u);
    expect(reference.exitCodes.map((entry) => entry.code)).toEqual([0, 1, 2, 125]);
    expect(invoke('--version').stdout.toString()).toBe(`abx ${reference.version}\n`);
    const help = reference.commands.find((command) => command.name === 'help');
    const status = reference.commands.find((command) => command.name === 'status');
    expect(status?.json?.shape).toMatchObject({ host: { support: 'supported | refuse' } });
    expect(help?.options).toContainEqual({
      name: '--agent-mode',
      short: null,
      value: null,
      choices: null,
      default: null,
      repeatable: false,
      appliesAt: null,
      hidden: true,
      deprecated: true,
      description: expect.stringContaining('Deprecated'),
    });
    expect(reference.boxSelection).toContain('fails and lists the names when several exist');
    const run = reference.commands.find((command) => command.name === 'run');
    expect(run?.options).toContainEqual(
      expect.objectContaining({
        name: '--net',
        choices: ['off', 'restricted'],
        default: expect.any(String),
      }),
    );
    expect(run?.options).toContainEqual(
      expect.objectContaining({ name: '--session', short: '-s', value: 'NAME' }),
    );
    expect(run?.options).toContainEqual(
      expect.objectContaining({ name: '--allow', repeatable: true }),
    );
    const terminal = Object.fromEntries(
      reference.commands.map((command) => [command.name, command.terminal]),
    );
    expect(terminal).toMatchObject({
      tui: 'always',
      wizard: 'always',
      shell: 'unless a guest command follows --',
      ls: 'never',
    });
    const auth = reference.commands.find((command) => command.name === 'auth');
    expect(auth?.subcommands.map((command) => command.name)).toEqual([
      'status',
      'set',
      'login',
      'connectors',
      'verify',
      'refresh',
      'revoke',
    ]);
    expect(auth?.subcommands.find((command) => command.name === 'login')?.terminal).toBe('always');
    for (const name of ['ls', 'net']) {
      const command = reference.commands.find((entry) => entry.name === name);
      expect(command?.json?.shape).toBeDefined();
    }

    expect(
      auth?.subcommands.find((command) => command.name === 'status')?.json?.shape,
    ).toBeDefined();
    expect(invoke('help', '--agent-mode').stdout.toString()).toBe(json);
    expect(reference.commands.map((command) => command.name).toSorted()).toEqual([
      'auth',
      'diff',
      'help',
      'image',
      'land',
      'ls',
      'net',
      'rm',
      'run',
      'shell',
      'skill',
      'status',
      'stop',
      'tui',
      'wizard',
      'workspace',
    ]);
    expect(reference.agents.map((agent) => agent.name)).toEqual(AGENT_NAMES);
    expect(reference.agents.find((agent) => agent.name === 'codex')?.auth).toContainEqual(
      expect.objectContaining({ provider: 'openai', mode: 'device', access: ['masked'] }),
    );
    for (const command of reference.commands) {
      const commandHelp = invoke('help', command.name);
      expect(commandHelp.exitCode).toBe(0);
      expect(commandHelp.stderr.toString()).toBe('');
      for (const usage of command.usage) {
        expect(commandHelp.stdout.toString()).toContain(usage);
      }

      expect(invoke(command.name, '--help').stdout.toString()).toBe(commandHelp.stdout.toString());
      for (const sub of command.subcommands) {
        const page = invoke('help', command.name, sub.name);
        expect(page.exitCode).toBe(0);
        for (const usage of sub.usage) {
          expect(page.stdout.toString()).toContain(usage);
        }

        expect(invoke(command.name, sub.name, '--help').stdout.toString()).toBe(
          page.stdout.toString(),
        );
      }
    }

    expect(json).not.toContain('_renew-box');
  });

  it('documents scratch scope and resolves prefixed help without host setup', () => {
    const reference = parseReference(invoke('--agent-mode').stdout.toString());
    expect(reference.globalOptions).toContainEqual(expect.objectContaining({ name: '--no-git' }));
    expect(reference.globalOptions).toContainEqual(
      expect.objectContaining({ name: '-C', value: 'DIR' }),
    );
    for (const topic of ['ls', 'net', 'stop', 'rm', 'diff']) {
      expect(invoke('help', topic).stdout.toString()).toContain('--no-git');
    }

    expect(invoke('--no-git', 'claude', '--help').stdout.toString()).toBe(
      invoke('help', 'claude').stdout.toString(),
    );
    expect(invoke('--no-git', 'ls', '--all').stderr.toString()).toContain('--all');
    const stop = invoke('--no-git', 'stop', '--all');
    expect(stop.exitCode).toBe(2);
    expect(stop.stderr.toString()).toContain('--all');
  });

  it('distinguishes host help from guest arguments', () => {
    const imageHelp = invoke('image', 'build', '-h');
    expect(imageHelp.exitCode).toBe(0);
    expect(imageHelp.stdout.toString()).toContain('--rebuild');
    const imageTopic = invoke('image', '--help');
    expect(imageTopic.exitCode).toBe(0);
    expect(imageTopic.stdout.toString()).toContain('abx image build');
    expect(invoke('help', 'image', 'build').stdout.toString()).toBe(imageHelp.stdout.toString());
    expect(invoke('codex', '--help').stdout.toString()).toContain('--auth-profile');

    for (const args of [
      ['shell', 'task', '--', '--help', '--agent-mode'],
      ['run', 'codex', '--', '-h'],
    ]) {
      const result = invoke(...args);
      // Without a terminal these are one-shot launches, so an abx failure exits with 125.
      expect(result.exitCode).toBe(125);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toContain('ABX_HOME');
    }
  });

  it('focuses help on the requested subject in either spelling', () => {
    const github = invoke('help', 'auth', 'github');
    expect(github.exitCode).toBe(0);
    expect(github.stdout.toString()).toContain('abx auth set github --repo');
    expect(github.stdout.toString()).not.toContain('abx auth revoke');
    expect(invoke('auth', 'github', '--help').stdout.toString()).toBe(github.stdout.toString());

    const codex = invoke('help', 'auth', 'codex');
    expect(codex.exitCode).toBe(0);
    expect(codex.stdout.toString()).toContain('openai');
    expect(codex.stdout.toString()).not.toContain('--checkout');
    expect(invoke('auth', 'codex', '--help').stdout.toString()).toBe(codex.stdout.toString());

    const launch = invoke('help', 'run', 'codex');
    expect(launch.exitCode).toBe(0);
    expect(launch.stdout.toString()).toContain('abx codex');
    expect(invoke('run', 'codex', '--help').stdout.toString()).toBe(launch.stdout.toString());
  });

  it('leaves the home directory untouched when the auth subject is unknown', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-help-home-'));
    try {
      const result = spawnSync(binary, ['auth', 'status', 'bad-subject'], {
        cwd: home,
        env: {
          HOME: home,
          ABX_HOME: home,
          ABX_SMOLVM_STATE_DIR: join(home, 'engine'),
          ABX_SMOLVM: '/nonexistent/abx-test-smolvm',
        },
      });
      expect(result.status).toBe(2);
      expect(result.stderr.toString()).toContain('Unknown auth subject "bad-subject"');
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reports bad discovery requests on stderr', () => {
    for (const args of [
      ['help', 'missing'],
      ['help', 'image', 'missing'],
      ['image', 'missing', '--help'],
      ['--agent-mode', 'stop'],
    ]) {
      const result = invoke(...args);
      expect(result.exitCode).toBe(2);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toContain('abx');
    }
  });

  it('exits 2 for usage errors, 125 in one-shot launches, and names the closest match', () => {
    const cases: Array<[Array<string>, string]> = [
      [['lst'], 'Unknown command "lst". Did you mean ls?'],
      [['--verison'], 'Did you mean --version?'],
      [['shell', '--access', 'masked'], 'Unknown option "--access" for abx shell.'],
      [['claude', '--net', 'off', '--net=off'], '--net can be given only once.'],
      [['claude', '--net=open'], '--net must be one of off, restricted'],
      [['stop', '--yes'], 'Unknown option "--yes" for abx stop.'],
      [['land', '--confirm-executable'], 'Unknown option "--confirm-executable" for abx land.'],
      [['image', 'build', '--typo'], 'Unknown option "--typo" for abx image build.'],
      [['auth', 'claude'], 'run abx auth set claude'],
      [['auth', 'refresh'], 'abx auth refresh <box> [agent]'],
      [['--scratch', 'ls'], 'Unknown option "--scratch"'],
      [['shell', '-s', 'Bad', '--', 'true'], 'Invalid session name "Bad".'],
      [['rm'], 'abx rm <box>...'],
    ];
    for (const [args, message] of cases) {
      const result = invoke(...args);
      // Without a terminal, shell and agent launches are one-shot.
      const launch = args[0] === 'shell' || args[0] === 'claude';
      expect(result.exitCode).toBe(launch ? 125 : 2);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toContain(message);
    }
  });

  it('points stop at rm and documents exit statuses and guest passthrough', () => {
    expect(invoke('help', 'stop').stdout.toString()).toContain('abx rm');
    const shell = invoke('help', 'shell').stdout.toString();
    expect(shell).toContain("exits with the guest command's exit status");
    expect(shell).toContain('Exit status: 0 success, 1 failure, 2 usage error.');
    expect(invoke('help', 'run').stdout.toString()).toContain('125');
    expect(invoke('help', 'run').stdout.toString()).toContain('When creating a box');
    expect(invoke('help', 'stop').stdout.toString()).toContain(
      'Global options: -C DIR, --no-git, -h (see abx --help)',
    );
    expect(invoke('help', 'land').stdout.toString()).toContain(
      'abx land [box] [--merge | --squash] [--allow-executable]',
    );
  });
});

type CommandDoc = {
  name: string;
  options: Array<unknown>;
  terminal: unknown;
  usage: Array<string>;
  json: { shape: unknown } | undefined;
  subcommands: Array<CommandDoc>;
};

type AgentDoc = {
  name: string;
  auth: unknown;
};

type ReferenceDoc = {
  schemaVersion: unknown;
  version: string;
  exitCodes: Array<{ code: unknown }>;
  boxSelection: unknown;
  globalOptions: Array<unknown>;
  commands: Array<CommandDoc>;
  agents: Array<AgentDoc>;
};

const asArray = (value: unknown, label: string): Array<unknown> => {
  if (!Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an array.`);
  }

  return value;
};

const asString = (value: unknown, label: string): string => {
  if (typeof value !== 'string') {
    throw new Error(`Expected ${label} to be a string.`);
  }

  return value;
};

const parseCommandDoc = (value: unknown): CommandDoc => {
  if (!isRecord(value)) {
    throw new Error('Expected command to be an object.');
  }

  const name = asString(value.name, 'command.name');
  const usage = asArray(value.usage, `${name}.usage`).map((item) =>
    asString(item, `${name}.usage`),
  );
  const subcommands = Array.isArray(value.subcommands)
    ? value.subcommands.map(parseCommandDoc)
    : [];
  return {
    name,
    options: Array.isArray(value.options) ? value.options : [],
    terminal: value.terminal,
    usage,
    json: isRecord(value.json) ? { shape: value.json.shape } : undefined,
    subcommands,
  };
};

const parseReference = (text: string): ReferenceDoc => {
  const root = decodeJson(text);
  if (!isRecord(root)) {
    throw new Error('Expected reference to be an object.');
  }

  return {
    schemaVersion: root.schemaVersion,
    version: asString(root.version, 'version'),
    exitCodes: asArray(root.exitCodes, 'exitCodes').map((entry) => {
      if (!isRecord(entry)) {
        throw new Error('Expected exitCode to be an object.');
      }

      return { code: entry.code };
    }),
    boxSelection: root.boxSelection,
    globalOptions: asArray(root.globalOptions, 'globalOptions'),
    commands: asArray(root.commands, 'commands').map(parseCommandDoc),
    agents: asArray(root.agents, 'agents').map((entry) => {
      if (!isRecord(entry)) {
        throw new Error('Expected agent to be an object.');
      }

      return { name: asString(entry.name, 'agent.name'), auth: entry.auth };
    }),
  };
};
