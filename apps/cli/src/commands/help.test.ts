import { decodeJson } from '@agent-box/agent-api';
import { describe, expect, it, vi } from 'vite-plus/test';

import { runCli } from '../app.ts';
import { ERROR_CODES } from '../output/cli-error.ts';
import { renderHelp, renderOverview } from './help-render.ts';
import { COMMANDS } from './registry.ts';

describe('invocation help', () => {
  it('identifies the auth subject after the values of configuration flags', () => {
    const focused = helpOutput(['help', 'auth', 'codex']);
    expect(focused).toContain(
      'openai / device (access: masked) — Sign in to ChatGPT with Codex device authorization.',
    );
    expect(focused).toContain(
      'openai / device (access: global, local) — Run codex login --device-auth in the box.',
    );
    expect(focused).not.toContain('unverified');
    expect(
      helpOutput(['auth', 'set', '--provider', 'openai', '--mode', 'device', 'codex', '-h']),
    ).toBe(focused);
    expect(helpOutput(['auth', 'codex', '--help'])).toBe(focused);
  });

  it('shows explicit native login without secret references for Cursor', () => {
    const focused = helpOutput(['help', 'auth', 'cursor']);
    expect(focused).toContain(
      'abx auth set cursor [--provider PROVIDER] --mode login [--access local]',
    );
    expect(focused).toContain('abx auth set cursor --provider cursor --mode login --access local');
    expect(focused).not.toContain('[--mode MODE]');
    expect(focused).not.toContain('--from');
    expect(focused).not.toContain('masked');
    expect(focused).not.toContain('global');
  });

  it('shows only masked access and allows secret references for Pi and OpenCode', () => {
    for (const agent of ['pi', 'opencode']) {
      const focused = helpOutput(['help', 'auth', agent]);
      expect(focused).toContain('[--access masked] [--from URI]');
      expect(focused).toContain(`abx auth login ${agent} --provider`);
      expect(focused).not.toContain('global');
      expect(focused).not.toContain('local');
    }
  });

  it('shows shortcut help when the agent is followed by a box and host flags', () => {
    const focused = helpOutput(['help', 'codex']);
    expect(focused).toContain('abx codex [box] [options] [-- args...]');
    expect(helpOutput(['codex', 'fix-auth', '--no-tty', '--help', '--', 'guest-argv'])).toBe(
      focused,
    );
    expect(helpOutput(['shell', 'fix-auth', '--no-tty', '-h'])).toBe(helpOutput(['help', 'shell']));
  });
});

const START_HERE_COMMANDS = [
  'abx status',
  'abx image build',
  'abx auth set claude',
  'abx claude fix-auth',
  'abx diff fix-auth',
  'abx land fix-auth',
];

describe('root help in both renderers', () => {
  for (const terminal of [false, true]) {
    const overview = () => renderOverview(COMMANDS, terminal);

    it(`lists where to start (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = overview();
      expect(text).toContain('Start here');
      const positions = START_HERE_COMMANDS.map((command) => text.indexOf(`  ${command} `));
      expect(positions).not.toContain(-1);
      expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      expect(text.indexOf('Start here')).toBeLessThan(text.indexOf('Global options'));
      expect(text).toContain('(Git)');
    });

    it(`keeps the full global option table and hides --agent-mode (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = overview();
      expect(text).toContain('Run as if abx was started in DIR');
      expect(text).toContain('--version');
      expect(text).not.toContain('--agent-mode');
    });
  }
});

describe('command help in both renderers', () => {
  const run = COMMANDS.find((command) => command.name === 'run');
  const shell = COMMANDS.find((command) => command.name === 'shell');
  const image = COMMANDS.find((command) => command.name === 'image');
  const help = COMMANDS.find((command) => command.name === 'help');
  if (!run || !shell || !image || !help) {
    throw new Error('Missing commands.');
  }

  for (const terminal of [false, true]) {
    it(`renders arguments from the page (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = renderHelp(run, 'run', terminal);
      expect(text).toContain('Arguments');
      expect(text).toContain('<agent>');
      expect(text).toContain('[box]');
      expect(text).toContain('fails with ambiguous-box');
      expect(text).toContain('--no-create');
      expect(text.indexOf('Arguments')).toBeLessThan(text.indexOf('Options'));
      const rm = COMMANDS.find((command) => command.name === 'rm');
      expect(rm && renderHelp(rm, 'rm', terminal)).toContain('<box>...');
    });

    it(`prints one line of global options (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = renderHelp(shell, 'shell', terminal);
      expect(text).toContain('Global options: -C DIR, --no-git, -h (see abx --help)');
      expect(text).not.toContain('Run as if abx was started in DIR');
      expect(text).not.toContain('Ignore Git and use the scratch boxes');
    });

    it(`groups the creation flags (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = renderHelp(run, 'run', terminal);
      const group = text.indexOf('When creating a box');
      expect(group).toBeGreaterThan(text.indexOf('Options'));
      expect(text).toContain("Must match the box's recorded value when it already exists.");
      for (const name of ['--net', '--allow', '--agents', '--access', '--auth-profile']) {
        expect(text.indexOf(`  ${name}`)).toBeGreaterThan(group);
      }

      for (const name of ['--session', '--no-tty', '--no-create', '--create']) {
        expect(text.indexOf(name)).toBeLessThan(group);
      }

      const shellText = renderHelp(shell, 'shell', terminal);
      expect(shellText).toContain('--root');
      expect(shellText.indexOf('--root')).toBeLessThan(shellText.indexOf('When creating a box'));
      expect(shellText).not.toContain('--auth-profile');
    });

    it(`lists subcommands with their summaries (${terminal ? 'terminal' : 'plain'})`, () => {
      const text = renderHelp(image, 'image', terminal);
      expect(text).toContain('Subcommands');
      expect(text).toMatch(/\n {2}build {2}Build or rebuild/u);
      for (const name of ['auth', 'workspace']) {
        const command = COMMANDS.find((entry) => entry.name === name);
        const page = command && renderHelp(command, name, terminal);
        expect(page).toContain('Subcommands');
        for (const sub of command?.subcommands ?? []) {
          expect(page).toContain(sub.summary);
        }
      }

      expect(renderHelp(shell, 'shell', terminal)).not.toContain('Subcommands');
    });

    it(`does not render hidden flags (${terminal ? 'terminal' : 'plain'})`, () => {
      expect(renderHelp(help, 'help', terminal)).not.toContain('--agent-mode');
      expect(renderHelp(help, 'help', terminal)).toContain('--json');
      expect(helpOutput(['help', 'help'])).not.toContain('--agent-mode');
    });
  }

  it('keeps 125 and the headless form in the run and shell notes only', () => {
    const text = renderHelp(run, 'run', false);
    expect(text).toContain('125');
    expect(text).toContain('abx claude <box> --no-create --no-tty -- -p "<task>"');
    expect(renderHelp(shell, 'shell', false)).toContain('125');
    const ls = COMMANDS.find((command) => command.name === 'ls');
    expect(ls && renderHelp(ls, 'ls', false)).not.toContain('125');
  });
});

describe('agent reference', () => {
  it('lists every error code, the envelope, ABX_JSON and the one-shot exit status', () => {
    const reference = helpOutput(['help', '--json']);
    expect(reference).toContain('"schemaVersion": 5,');
    const positions = ERROR_CODES.map((entry) => reference.indexOf(`"code": "${entry.code}",`));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(positions.toSorted((left, right) => left - right));
    expect(ERROR_CODES.map((entry) => entry.code)).toContain('usage');
    expect(new Set(ERROR_CODES.map((entry) => entry.code)).size).toBe(33);
    expect(reference).toContain('"code": "lock-busy",\n      "meaning": "Another abx process');
    expect(reference).toContain('"errors": "When --json is among the arguments before --');
    expect(reference).toContain('"name": "ABX_JSON",');
    expect(reference).toContain('"code": 125,');
  });
});

describe('option metadata in the reference', () => {
  it('marks creation options, and hides and deprecates --agent-mode', () => {
    const { globalOptions } = readReference();
    const commands = referenceCommands();
    const options = commands.find((command) => command.name === 'run')?.options ?? [];
    const creation = options.filter((option) => option.appliesAt === 'creation');
    expect(creation.map((option) => option.name)).toEqual([
      '--net',
      '--allow',
      '--agents',
      '--access',
      '--auth-profile',
      '--connectors',
      '--no-connectors',
    ]);
    expect(options.find((option) => option.name === '--no-create')?.appliesAt).toBeNull();
    const agentMode = globalOptions.find((option) => option.name === '--agent-mode');
    expect(agentMode).toMatchObject({ hidden: true, deprecated: true });
    expect(globalOptions.find((option) => option.name === '--version')).toMatchObject({
      hidden: false,
      deprecated: false,
    });
    const helpOptions = commands.find((command) => command.name === 'help')?.options ?? [];
    expect(helpOptions.find((option) => option.name === '--agent-mode')).toMatchObject({
      hidden: true,
      deprecated: true,
    });
  });

  it('shortens --no-git to one sentence', () => {
    const noGit = readReference().globalOptions.find((option) => option.name === '--no-git');
    expect(noGit?.description).not.toContain('.abx/workspace.json');
    expect(noGit?.description.match(/\./gu)?.length).toBe(1);
  });
});

describe('command metadata in the reference', () => {
  const find = (entries: Array<Entry>, path: string): Entry | undefined => {
    const [head, ...rest] = path.split(' ');
    const entry = entries.find((candidate) => candidate.name === head);
    return rest.length === 0 || entry === undefined
      ? entry
      : find(entry.subcommands, rest.join(' '));
  };

  it('states when each command needs a terminal and which commands start a box', () => {
    const entries = referenceCommands();
    const terminal = (path: string) => find(entries, path)?.terminal;
    expect(terminal('wizard')).toBe('always');
    expect(terminal('auth login')).toBe('always');
    expect(terminal('ls')).toBe('never');
    expect(terminal('shell')?.startsWith('unless ')).toBe(true);
    expect(terminal('auth set')?.startsWith('unless ')).toBe(true);
    const starts = entries.filter((entry) => entry.startsBox).map((entry) => entry.name);
    expect(starts.toSorted()).toEqual(['diff', 'land', 'rm', 'run', 'shell']);
    expect(find(entries, 'auth verify')?.bootsProbeMachine).toBe(true);
  });

  it('declares a JSON shape for every command with --json', () => {
    const entries = referenceCommands();
    for (const path of ['rm', 'stop', 'land', 'diff', 'status', 'image', 'image build', 'ls']) {
      expect(find(entries, path)?.json?.shape).toBeDefined();
    }

    for (const path of ['workspace link', 'workspace new']) {
      expect(find(entries, path)?.json?.shape).toBeDefined();
    }
  });
});

function readReference(): Reference {
  const reference: unknown = decodeJson(helpOutput(['help', '--json']));
  if (!isReference(reference)) {
    throw new Error('The reference has no global options or commands.');
  }

  return reference;
}

const isReference = (value: unknown): value is Reference =>
  typeof value === 'object' && value !== null && 'globalOptions' in value && 'commands' in value;

const unavailable = (): never => {
  throw new Error('Help accessed native host services.');
};

function helpOutput(args: Array<string>): string {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

  try {
    expect(
      runCli(args, {
        spawnWorker: unavailable,
        replace: unavailable,
        lock: { acquire: unavailable, release: unavailable },
      }),
    ).toBe(0);
    return log.mock.calls.map(([output]) => String(output)).join('\n');
  } finally {
    log.mockRestore();
  }
}

const referenceCommands = (): Array<Entry> => readReference().commands.filter(isEntry);

const isEntry = (value: unknown): value is Entry =>
  typeof value === 'object' && value !== null && 'name' in value && 'terminal' in value;

type Reference = {
  globalOptions: Array<OptionEntry>;
  commands: Array<unknown>;
};

type OptionEntry = {
  name: string;
  description: string;
  appliesAt: string | null;
  hidden: boolean;
  deprecated: boolean;
};

type Entry = {
  name: string;
  terminal: string;
  startsBox: boolean;
  bootsProbeMachine: boolean;
  options: Array<OptionEntry>;
  json: { shape: unknown } | null;
  subcommands: Array<Entry>;
};
