import type { Smolvm } from '@agent-box/smolvm';
import type { MockInstance } from 'vite-plus/test';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tty from 'node:tty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { CommandContext } from './command.ts';
import type { ParsedArgs } from './flags.ts';

import { boxLabels, machineName } from '../boxes/machine.ts';
import { storeBox } from '../boxes/state.fixture.ts';
import { makeBackend, makeBox, REPO_ID, statusFor } from '../boxes/stop.fixture.ts';
import { LOCK } from '../lock.fixture.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { listCommand } from './ls.ts';
import { UsageError } from './usage-error.ts';

vi.mock('node:tty', { spy: true });

beforeEach(() => {
  vi.spyOn(tty, 'isatty').mockReturnValue(false);
});

afterEach(() => {
  vi.mocked(tty.isatty).mockRestore();
});

type ListedSession = {
  name: string;
  program: string;
  conversation: string;
  conversationState: string;
  running: boolean | null;
};

type ListedBox = {
  name: string;
  workspace: string | null;
  workspaceId: string;
  kind: string | null;
  status: string;
  state: string | null;
  network: { mode: string; hosts: Array<string> } | null;
  machine: string | null;
  access: Array<string>;
  message: string | null;
  sessions?: Array<ListedSession> | null;
};

const makeContext = (home: string, backend: Smolvm, scratch?: boolean): CommandContext => {
  const context: CommandContext = {
    commands: [],
    lock: LOCK,
    dispatch: () => 0,
    openHost: () => ({ home, backend, lock: LOCK }),
    replace: () => 0,
  };
  if (scratch !== undefined) {
    context.scratch = scratch;
  }

  return context;
};

const parseListedSession = (value: unknown): ListedSession => {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.program !== 'string' ||
    typeof value.conversation !== 'string' ||
    typeof value.conversationState !== 'string' ||
    (value.running !== null && typeof value.running !== 'boolean')
  ) {
    throw new TypeError('Invalid listed session JSON.');
  }

  return {
    name: value.name,
    program: value.program,
    conversation: value.conversation,
    conversationState: value.conversationState,
    running: value.running,
  };
};

const parseListedBox = (value: unknown): ListedBox => {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    (value.workspace !== null && typeof value.workspace !== 'string') ||
    typeof value.workspaceId !== 'string' ||
    (value.kind !== null && typeof value.kind !== 'string') ||
    typeof value.status !== 'string' ||
    (value.state !== null && typeof value.state !== 'string') ||
    (value.machine !== null && typeof value.machine !== 'string') ||
    !Array.isArray(value.access) ||
    !value.access.every((entry) => typeof entry === 'string') ||
    (value.message !== null && typeof value.message !== 'string')
  ) {
    throw new TypeError('Invalid listed box JSON.');
  }

  let network: { mode: string; hosts: Array<string> } | null = null;
  if (value.network !== null) {
    if (
      !isRecord(value.network) ||
      typeof value.network.mode !== 'string' ||
      !Array.isArray(value.network.hosts) ||
      !value.network.hosts.every((host) => typeof host === 'string')
    ) {
      throw new TypeError('Invalid listed box network JSON.');
    }

    network = { mode: value.network.mode, hosts: value.network.hosts };
  }

  const base: ListedBox = {
    name: value.name,
    workspace: value.workspace,
    workspaceId: value.workspaceId,
    kind: value.kind,
    status: value.status,
    state: value.state,
    network,
    machine: value.machine,
    access: value.access,
    message: value.message,
  };
  if ('sessions' in value) {
    if (value.sessions === null) {
      base.sessions = null;
    } else if (Array.isArray(value.sessions)) {
      base.sessions = value.sessions.map(parseListedSession);
    } else {
      throw new TypeError('Invalid listed box sessions JSON.');
    }
  }

  return base;
};

const parseBoxesJson = (raw: string): Array<ListedBox> => {
  const parsed = decodeJson(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.boxes)) {
    throw new TypeError('Invalid ls --json output.');
  }

  return parsed.boxes.map(parseListedBox);
};

const makeSessionsContext = (
  home: string,
  statuses: Array<ReturnType<typeof statusFor>>,
  exec: () => { code: number; stdout: string; stderr: string },
) => {
  const execs: Array<Array<string>> = [];
  const backend = makeBackend(statuses, []);
  const machine = backend.machine;
  const context = makeContext(
    home,
    {
      ...backend,
      machine: (name: string) => ({
        ...machine(name),
        exec: (argv: ReadonlyArray<string>) => {
          execs.push([...argv]);
          return exec();
        },
      }),
    },
    false,
  );
  return { context, execs };
};

describe('listCommand', () => {
  it('fails for a missing named box in a scratch directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-ls-home-'));
    try {
      const context = makeContext(home, makeBackend([], []), true);
      expect(() => listCommand.run(lsArgs(['nope']), context)).toThrow(
        'No managed box has that name in this scratch directory.',
      );
      expect(listCommand.run(lsArgs([]), context)).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function lsArgs(args: Array<string>): ParsedArgs {
  return parseArgs(args, { command: 'ls', flags: listCommand.flags });
}

describe('listCommand --all', () => {
  it('reports the registered workspace folder in JSON and in the table', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-ls-all-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      registerWorkspace(home, join(home, 'app'), 'git', REPO_ID);
      const folder = realpathSync(join(home, 'app'));
      const recorded = storeBox(home, { ...makeBox('recorded'), ready: true });
      const older = storeBox(home, {
        ...makeBox('older'),
        workspacePath: '/elsewhere',
        ready: true,
      });
      const backend = makeBackend([statusFor(recorded), statusFor(older)], []);
      const context = makeContext(home, backend);
      expect(listCommand.run(lsArgs(['--all', '--json']), context)).toBe(0);
      const boxes = parseBoxesJson(String(log.mock.calls[0]?.[0]));
      const byName = new Map(boxes.map((box) => [box.name, box]));
      expect(byName.get('recorded')).toEqual({
        name: 'recorded',
        workspace: folder,
        workspaceId: REPO_ID,
        kind: 'git',
        status: 'ready',
        state: 'running',
        network: { mode: 'off', hosts: [] },
        machine: statusFor(recorded).name,
        access: [],
        message: null,
      });
      expect(byName.get('older')).toMatchObject({ workspace: folder, status: 'ready' });

      log.mockClear();
      expect(listCommand.run(lsArgs(['-a']), context)).toBe(0);
      const rows = log.mock.calls.map(([line]) => String(line));
      expect(rows).toContain(
        ['recorded', folder, 'running', 'off', statusFor(recorded).name].join('\t'),
      );
      expect(rows).toContain(['older', folder, 'running', 'off', statusFor(older).name].join('\t'));
    } finally {
      log.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('listCommand rows', () => {
  let home: string;
  let folder: string;
  let log: MockInstance<Console['log']>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'abx-ls-rows-'));
    registerWorkspace(home, join(home, 'repo'), 'git', REPO_ID);
    folder = realpathSync(join(home, 'repo'));
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    rmSync(home, { recursive: true, force: true });
  });

  const contextFor = (
    statuses: Array<ReturnType<typeof statusFor>>,
    scratch = false,
  ): CommandContext => makeContext(home, makeBackend(statuses, []), scratch);

  const jsonBoxes = (context: CommandContext, argv: Array<string>): Array<ListedBox> => {
    log.mockClear();
    expect(listCommand.run(lsArgs([...argv, '--json']), context)).toBe(0);
    return parseBoxesJson(String(log.mock.calls[0]?.[0]));
  };

  const lines = (): Array<string> => log.mock.calls.map((call) => String(call[0]));

  const scratchBox = (name: string, workspaceRepo = registerWorkspace(home, process.cwd())) =>
    storeBox(home, {
      ...makeBox(name),
      workspaceId: workspaceRepo,
      base: null,
      ready: true,
    });

  it('reports a box whose machine is gone as an error row without failing the listing', () => {
    const orphan = storeBox(home, { ...makeBox('orphan'), ready: true });
    const [row] = jsonBoxes(contextFor([]), ['--all']);
    expect(row).toMatchObject({ name: 'orphan', status: 'error', state: null, network: null });
    expect(row?.machine).toBeNull();
    expect(row?.access).toEqual([]);
    expect(String(row?.message)).toContain(machineName(orphan));
  });

  it('prints a box whose machine is gone as a tab-separated row', () => {
    storeBox(home, { ...makeBox('orphan'), ready: true });
    expect(listCommand.run(lsArgs(['--all']), contextFor([]))).toBe(0);
    expect(lines()[0]?.split('\t').slice(0, 2)).toEqual(['orphan', folder]);
  });

  it('reports a box whose machine labels disagree with its state as an error row', () => {
    const box = storeBox(home, { ...makeBox('drift'), ready: true });
    const status = {
      ...statusFor(box),
      labels: { ...boxLabels(box), 'agent-box.net': 'restricted' },
    };
    const [row] = jsonBoxes(contextFor([status]), ['--all']);
    expect(row?.status).toBe('error');
    expect(typeof row?.message).toBe('string');
  });

  it('reports a box that was never finished as incomplete', () => {
    const box = storeBox(home, makeBox('half'));
    const [row] = jsonBoxes(contextFor([statusFor(box)]), ['--all']);
    expect(row).toMatchObject({ name: 'half', status: 'incomplete', state: null, machine: null });
  });

  it('prints an unfinished box as a tab-separated row', () => {
    const box = storeBox(home, makeBox('half'));
    listCommand.run(lsArgs(['--all']), contextFor([statusFor(box)]));
    expect(lines()).toEqual([['half', folder, 'incomplete'].join('\t')]);
  });

  it('reports a machine without host state and shows its machine name', () => {
    const lost = { ...makeBox('lost'), ready: true };
    const [row] = jsonBoxes(contextFor([statusFor(lost)]), ['--all']);
    expect(row).toMatchObject({
      name: 'lost',
      workspaceId: REPO_ID,
      status: 'missing-state',
      kind: 'git',
      workspace: folder,
      message: `missing host state (${machineName(lost)})`,
    });
  });

  it('ignores machines that agent-box did not label completely', () => {
    const lost = { ...makeBox('lost'), ready: true };
    const unlabeled = { ...statusFor(lost), labels: { 'agent-box.workspace': REPO_ID } };
    expect(jsonBoxes(contextFor([unlabeled]), ['--all'])).toEqual([]);
  });

  describe('with --sessions', () => {
    const SESSIONS = [
      {
        name: 'claude',
        program: 'claude',
        term: 'xterm-256color',
        conversation: '11111111-1111-4111-8111-111111111111',
        conversationState: 'confirmed' as const,
      },
      {
        name: 'root-shell',
        program: 'root-shell',
        term: 'xterm-256color',
        conversation: '22222222-2222-4222-8222-222222222222',
        conversationState: 'pending' as const,
      },
    ];

    it('reports which recorded sessions are live with one guest command per running box', () => {
      const box = storeBox(home, { ...makeBox('task'), ready: true, sessions: SESSIONS });
      const stdout = '/run/agent-box/agent/claude.sock\n/run/agent-box/agent/other.sock\n';
      const { context, execs } = makeSessionsContext(home, [statusFor(box)], () => ({
        code: 0,
        stdout,
        stderr: '',
      }));
      const [row] = jsonBoxes(context, ['--all', '--sessions']);
      expect(row?.sessions).toEqual([
        { ...sessionJson(SESSIONS[0]), running: true },
        { ...sessionJson(SESSIONS[1]), running: false },
      ]);
      expect(execs).toHaveLength(1);
    });

    it('reports null sessions for a stopped box and unknown liveness when the guest fails', () => {
      const stopped = storeBox(home, { ...makeBox('idle'), ready: true, sessions: SESSIONS });
      const running = storeBox(home, { ...makeBox('busy'), ready: true, sessions: SESSIONS });
      const idle = { ...statusFor(stopped), state: 'stopped' as const, reportedState: 'stopped' };
      const { context } = makeSessionsContext(home, [idle, statusFor(running)], () => ({
        code: 2,
        stdout: '',
        stderr: 'failed',
      }));
      const rows = jsonBoxes(context, ['--all', '--sessions']);
      expect(rows.find((row) => row.name === 'idle')?.sessions).toBeNull();
      const busy = rows.find((row) => row.name === 'busy');
      expect(busy?.sessions).toEqual(
        SESSIONS.map((entry) => ({ ...sessionJson(entry), running: null })),
      );
    });

    it('leaves the sessions out without the option and runs nothing in the guest', () => {
      const box = storeBox(home, { ...makeBox('task'), ready: true, sessions: SESSIONS });
      const { context, execs } = makeSessionsContext(home, [statusFor(box)], () => ({
        code: 0,
        stdout: '',
        stderr: '',
      }));
      const [row] = jsonBoxes(context, ['--all']);
      expect(row).not.toHaveProperty('sessions');
      expect(execs).toEqual([]);
    });
  });

  describe('with terminal control characters in host-controlled text', () => {
    const escape = String.fromCharCode(27);
    const contextWithHostileNames = (): CommandContext => {
      const workspaceId = registerWorkspace(home, join(home, `${escape}[31mred`));
      const box = storeBox(home, { ...makeBox('colored'), workspaceId, base: null, ready: true });
      const rogue = {
        ...statusFor({ ...makeBox('rogue'), ready: true }),
        name: `abx-${escape}[2Jx`,
      };
      rogue.labels = {
        'agent-box.id': 'a-b',
        'agent-box.workspace': REPO_ID,
        'agent-box.box': `rogue${escape}[0m`,
      };
      return contextFor([statusFor(box), rogue]);
    };

    it('never prints a raw control character in the JSON document', () => {
      log.mockClear();
      listCommand.run(lsArgs(['--all', '--json']), contextWithHostileNames());
      const document = String(log.mock.calls[0]?.[0]);
      expect(document).not.toContain(escape);
      expect(document).toContain(String.raw`rogue\\u001b[0m`);
    });

    it('escapes them in the tab-separated rows', () => {
      listCommand.run(lsArgs(['--all']), contextWithHostileNames());
      const output = lines().join('\n');
      expect(output).not.toContain(escape);
      expect(output).toContain(String.raw`/\u001b[31mred`);
      expect(output).toContain(String.raw`rogue\u001b[0m`);
    });
  });

  describe('in the current scratch directory', () => {
    let original: string;
    let directory: string;

    beforeEach(() => {
      original = process.cwd();
      directory = mkdtempSync(join(tmpdir(), 'abx-ls-cwd-'));
      process.chdir(directory);
    });

    afterEach(() => {
      process.chdir(original);
      rmSync(directory, { recursive: true, force: true });
    });

    it('lists only the boxes of this directory', () => {
      const mine = scratchBox('mine');
      const other = scratchBox('other', registerWorkspace(home, join(home, 'other')));
      const statuses = [statusFor(mine), statusFor(other)];
      const boxes = jsonBoxes(contextFor(statuses, true), []);
      expect(boxes.map((box) => [box.name, box.kind])).toEqual([['mine', 'scratch']]);
    });

    it('filters by box name and rejects an unknown name', () => {
      const first = scratchBox('first');
      const second = scratchBox('second');
      const context = contextFor([statusFor(first), statusFor(second)], true);
      expect(jsonBoxes(context, ['second']).map((box) => box.name)).toEqual(['second']);
      expect(() => listCommand.run(lsArgs(['third']), context)).toThrow(
        'No managed box has that name in this scratch directory.',
      );
    });

    it('reports a machine without state only when it belongs to the listed scope', () => {
      const mine = scratchBox('mine');
      const stray = { ...statusFor(mine), name: 'abx-stray' };
      stray.labels = { ...stray.labels, 'agent-box.id': 'stray-id', 'agent-box.box': 'stray' };
      const foreign = { ...stray, name: 'abx-foreign' };
      foreign.labels = {
        ...stray.labels,
        'agent-box.workspace': registerWorkspace(home, join(home, 'other')),
        'agent-box.box': 'foreign',
      };
      const boxes = jsonBoxes(contextFor([statusFor(mine), stray, foreign], true), []);
      expect(boxes.map((box) => [box.name, box.status])).toEqual([
        ['mine', 'ready'],
        ['stray', 'missing-state'],
      ]);
      const everything = jsonBoxes(contextFor([statusFor(mine), stray, foreign]), ['--all']);
      expect(everything.map((box) => box.name).toSorted((a, b) => a.localeCompare(b))).toEqual([
        'foreign',
        'mine',
        'stray',
      ]);
    });

    it('lists nothing in JSON for an empty directory', () => {
      expect(jsonBoxes(contextFor([], true), [])).toEqual([]);
    });

    it('prints nothing for an empty directory when output is not a terminal', () => {
      expect(listCommand.run(lsArgs([]), contextFor([], true))).toBe(0);
      expect(lines()).toEqual([]);
    });
  });

  it('rejects a box name together with --all, and --all together with --no-git', () => {
    expect(() => listCommand.run(lsArgs(['--all', 'name']), contextFor([]))).toThrow(UsageError);
    expect(() => listCommand.run(lsArgs(['--all']), contextFor([], true))).toThrow(
      'Choose --no-git or --all.',
    );
  });
});

function sessionJson(
  session:
    | {
        name: string;
        program: string;
        conversation: string;
        conversationState: 'pending' | 'confirmed';
      }
    | undefined,
) {
  return {
    name: session?.name,
    program: session?.program,
    conversation: session?.conversation,
    conversationState: session?.conversationState,
  };
}
