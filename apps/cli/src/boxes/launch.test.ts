import type { NativeLoginAuthMode } from '@agent-box/agent-api';
import type { Invocation } from '@agent-box/smolvm';
import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { GUEST_HOME } from '@agent-box/agent-api';
import { codex } from '@agent-box/agent-codex';
import { cursor } from '@agent-box/agent-cursor';
import { detectHostTarget } from '@agent-box/host-platform';
import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { LaunchOptions, LaunchServices } from './launch.ts';
import type { Box } from './state.ts';

import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { classify, formatError } from '../output/errors.ts';
import { reportFailure } from '../output/report-failure.ts';
import { readMarker, writeMarker } from '../workspaces/marker.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { launchBox, reservedNameWarning } from './launch.ts';
import { boxLabels, machineName } from './machine.ts';
import { mountedStatus, sharedMounts, storeBox } from './state.fixture.ts';
import { newBox, readBox } from './state.ts';

const BOX = 'task';
const OFFLINE = networkPolicy('off', []);
const RESERVED_NAMES = ['codex', 'ls'];
const NOT_OK = { code: 1, stdout: '', stderr: '' };
const OK = { code: 0, stdout: '', stderr: '' };

type Exec = { argv: ReadonlyArray<string>; user: string | undefined; env: Record<string, string> };
type Recorder = {
  execs: Array<Exec>;
  invocations: Array<{
    args: ReadonlyArray<string>;
    user: string | undefined;
    env: Record<string, string>;
  }>;
  replaced: Array<Array<string>>;
  ran: Array<Array<string>>;
};

let home: string;
let workspace: string;
let originalCwd: string;
let originalHome: string | undefined;
let recorder: Recorder;
let current: { box: Box; status: FakeStatus } | undefined;

beforeEach(() => {
  originalCwd = process.cwd();
  originalHome = process.env.ABX_HOME;
  home = mkdtempSync(join(tmpdir(), 'abx-launch-home-'));
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'abx-launch-work-')));
  process.env.ABX_HOME = home;
  process.chdir(workspace);
  recorder = { execs: [], invocations: [], replaced: [], ran: [] };
  current = undefined;
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) {
    delete process.env.ABX_HOME;
  } else {
    process.env.ABX_HOME = originalHome;
  }

  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe('reservedNameWarning', () => {
  it('warns for a name that is also a command or agent', () => {
    expect(reservedNameWarning('codex', RESERVED_NAMES)).toBe(
      'Creating a box named codex, which is also a command or agent name. ' +
        'Use another name if you meant abx codex.',
    );
  });

  it('stays silent for other names', () => {
    expect(reservedNameWarning('fix-auth', RESERVED_NAMES)).toBeUndefined();
    expect(reservedNameWarning('codex', [])).toBeUndefined();
  });
});

describe('launchBox', () => {
  it('refuses an interactive shell without a terminal before touching the host', () => {
    const services = {
      openHost: () => {
        throw new Error('The host must not be opened.');
      },
      replace: () => 0,
    };
    let thrown: unknown;
    try {
      launchBox(services, options({ command: [] }));
    } catch (error) {
      thrown = error;
    }

    expect(classify(thrown).code).toBe('needs-terminal');
    expect(formatError(thrown)).toBe(
      'An interactive shell needs a terminal. Use -- COMMAND for one-shot mode.',
    );
  });

  it('rejects a relative ABX_HOME before opening the host', () => {
    process.env.ABX_HOME = 'relative/home';
    expect(() => launchBox(services({}), options({ command: ['true'] }))).toThrow(
      'ABX_HOME must be an absolute path.',
    );
    expect(recorder.replaced).toEqual([]);
  });

  it('starts renewal when opening a saved Linux box with a host-managed login', () => {
    saveBox({
      agents: ['codex'],
      auth: [
        {
          agent: 'codex',
          provider: 'openai',
          mode: 'device',
          from: 'host-login://codex/work/team',
        },
      ],
    });
    const spawnWorker = vi.fn<(args: string, env: string) => number>(() => 0);
    const launch = {
      ...services({}),
      openHost: () => ({ ...host({}), target: detectHostTarget('linux', 'arm64'), spawnWorker }),
    };
    expect(launchBox(launch, options({ command: ['true'] }))).toBe(7);
    expect(spawnWorker).toHaveBeenCalledOnce();
  });

  it('runs a one-shot command as the agent user and waits for its invocation', () => {
    saveBox({});
    const status = launchBox(services({}), options({ command: ['ls', '-l'] }));
    expect(status).toBe(7);
    expect(recorder.invocations).toHaveLength(1);
    expect(recorder.invocations[0]?.args).toEqual(['ls', '-l']);
    expect(recorder.invocations[0]?.user).toBe('1000:1000');
    expect(recorder.invocations[0]?.env.HOME).toBe(GUEST_HOME);
    expect(recorder.ran).toEqual([['smolvm', 'exec', 'fixture']]);
    expect(recorder.replaced).toEqual([]);
  });

  it('passes the guest status of a one-shot command through unchanged', () => {
    saveBox({});
    expect(launchBox(services({ status: 2 }), options({ command: ['sh', '-c', 'exit 2'] }))).toBe(
      2,
    );
  });

  it('runs a shell command as one-shot even when a terminal is attached', () => {
    saveBox({});
    launchBox(services({ terminal: true }), options({ command: ['true'], noTty: false }));
    expect(recorder.ran).toHaveLength(1);
    expect(recorder.replaced).toEqual([]);
  });

  it('reports a missing image as image-missing, which a one-shot launch exits with 125', () => {
    let thrown: unknown;
    try {
      launchBox(services({}), options({ command: ['true'] }));
    } catch (error) {
      thrown = error;
    }

    expect(classify(thrown).code).toBe('image-missing');
    const argv = ['shell', '--', 'true'];
    const silent = { stderr: () => undefined, hasTerminal: () => false, env: {} };
    expect(reportFailure(thrown, { argv, ...silent })).toBe(125);
    expect(recorder.ran).toEqual([]);
  });

  it('writes no layout marker, workspace marker or lock when the image is missing', () => {
    expect(() => launchBox(services({}), options({ command: ['true'] }))).toThrow(
      'No offline base template is installed.',
    );
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it('rejects an agent the image does not contain before writing any state', () => {
    openHome();
    installImage(home, '@openai/codex@0.1.0');
    const thrown = failure(() => launchBox(services({}), options({ command: ['-p'] }), cursor));
    expect(classify(thrown).code).toBe('agent-not-in-image');
    expect(readdirSync(home).toSorted()).toEqual(['images', 'layout.json']);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it('refuses to reopen a box that was created while a TUI creation waited for its lock', () => {
    openHome();
    installImage(home, '@openai/codex@0.1.0');
    const workspaceId = registerWorkspace(home, workspace);
    const baseServices = services({});
    const lock = {
      ...LOCK,
      acquire: (path: string) => {
        if (path.endsWith(`/${BOX}.lock`)) {
          saveBox({});
        }

        return LOCK.acquire(path);
      },
    };
    const launchOptions = options({
      name: BOX,
      command: ['true'],
      createTarget: {
        workspaceId,
        workspaceKind: 'scratch',
        workspacePath: workspace,
        checkoutPath: workspace,
      },
    });
    const thrown = failure(() =>
      launchBox(
        { ...baseServices, openHost: () => ({ ...baseServices.openHost(), lock }) },
        launchOptions,
      ),
    );
    expect(classify(thrown).code).toBe('box-exists');
    expect(readBox(home, workspaceId, BOX)).toBeDefined();
    expect(recorder.ran).toEqual([]);
  });

  it.each(['preflight', 'marker lock'])(
    'refuses TUI Create when the folder was linked during %s',
    (point) => {
      openHome();
      installImage(home, '@openai/codex@0.1.0');
      const workspaceId = registerWorkspace(home, join(workspace, 'elsewhere'));
      const marker = join(workspace, '.abx');
      const link = () => writeMarker(marker, workspaceId, LOCK);
      const baseServices = services({});
      const lock = {
        ...LOCK,
        acquire: (path: string) => {
          if (point === 'marker lock' && path === join(marker, 'workspace.lock')) {
            link();
          }

          return LOCK.acquire(path);
        },
      };
      const openHost = () => {
        if (point === 'preflight') {
          link();
        }

        return { ...baseServices.openHost(), lock };
      };
      const launchOptions = options({
        name: BOX,
        command: ['true'],
        createTarget: {
          workspaceId: undefined,
          workspaceKind: 'scratch',
          workspacePath: workspace,
          checkoutPath: workspace,
        },
      });
      expect(() => launchBox({ ...baseServices, openHost }, launchOptions)).toThrow('now linked');
      expect(readMarker(marker)).toBe(workspaceId);
      expect(readBox(home, workspaceId, BOX)).toBeUndefined();
      expect(recorder.ran).toEqual([]);
    },
  );

  describe('without creation', () => {
    it('fails with no-box for a named box that does not exist, writing nothing', () => {
      const thrown = failure(() =>
        launchBox(services({}), options({ command: ['true'], name: 'nope', create: false })),
      );
      expect(classify(thrown).code).toBe('no-box');
      expect(formatError(thrown)).toContain('Box nope does not exist in this scratch directory.');
      expect(readdirSync(home)).toEqual([]);
      expect(readdirSync(workspace)).toEqual([]);
    });

    it('fails with no-box when no box is named and the workspace has none', () => {
      const thrown = failure(() =>
        launchBox(services({}), options({ command: ['true'], create: false })),
      );
      expect(classify(thrown).code).toBe('no-box');
      saveBox({});
      const other = failure(() =>
        launchBox(services({}), options({ command: ['true'], name: 'other', create: false })),
      );
      expect(classify(other).code).toBe('no-box');
    });

    it('opens an existing box', () => {
      saveBox({});
      launchBox(services({}), options({ command: ['true'], name: BOX, create: false }));
      expect(recorder.ran).toHaveLength(1);
    });
  });

  it('runs a one-shot command as root with --root', () => {
    saveBox({});
    launchBox(services({}), options({ command: ['id'], root: true }));
    expect(recorder.invocations[0]?.user).toBe('0:0');
    expect(recorder.invocations[0]?.env.HOME).toBe('/root');
  });

  it('selects the only box in the workspace when no name is given', () => {
    saveBox({ name: 'only-box' });
    launchBox(services({}), options({ command: ['true'] }));
    expect(recorder.invocations).toHaveLength(1);
  });

  it('refuses to launch when the box has no /work directory', () => {
    saveBox({});
    const failing = services({ failing: (argv) => argv[0] === 'test' && argv[1] === '-d' });
    expect(() => launchBox(failing, options({ command: ['true'] }))).toThrow(
      'The box is missing its /work directory.',
    );
    expect(recorder.invocations).toEqual([]);
  });

  it('tells the user to rebuild the image when the agent is not installed', () => {
    saveBox({ agents: ['codex'] });
    const failing = services({ failing: (argv) => argv[1] === '-x' });
    expect(() => launchBox(failing, options({ command: ['--help'] }), codex)).toThrow(
      'Add codex to the base image with abx image build. Existing boxes keep their original image.',
    );
    expect(recorder.execs.map((exec) => exec.argv.join(' '))).toContain(
      'test -x /usr/local/bin/codex',
    );
  });

  it('checks the adapter launcher path instead of /usr/local/bin when it has one', () => {
    saveBox({ agents: ['cursor'] });
    launchBox(services({}), options({ command: ['--help'] }), cursor);
    const executable = cursor.executable ?? '';
    expect(executable).not.toBe('');
    expect(recorder.execs.map((exec) => exec.argv.join(' '))).toContain(`test -x ${executable}`);
  });

  it('refuses an agent the box was not created for', () => {
    saveBox({ agents: [] });
    expect(() => launchBox(services({}), options({ command: ['--help'] }), codex)).toThrow(
      `Box ${BOX} does not grant authority to codex. Create a new named box.`,
    );
  });

  it('refuses to change the network or agents of an existing box with fixed-option', () => {
    saveBox({});
    expect(() =>
      launchBox(services({}), options({ command: ['true'], allowedHosts: ['example.com'] })),
    ).toThrow('Network and agent selection are fixed when a box is created.');
    const thrown = failure(() =>
      launchBox(services({}), options({ command: ['true'], network: 'restricted' })),
    );
    expect(classify(thrown).code).toBe('fixed-option');
    const agents = failure(() =>
      launchBox(services({}), options({ command: ['true'], agents: ['codex'] })),
    );
    expect(classify(agents).code).toBe('fixed-option');
  });

  it('accepts creation options equal to the recorded values', () => {
    saveBox({ agents: ['codex'] });
    launchBox(services({}), options({ command: ['true'], network: 'off' }));
    launchBox(services({}), options({ command: ['exec'], agents: ['codex'] }), codex);
    expect(recorder.ran).toHaveLength(2);
  });

  it('launches an agent without a stored login using its own arguments', () => {
    saveBox({ agents: ['codex'] });
    launchBox(services({}), options({ command: ['exec', 'fix it'] }), codex);
    expect(recorder.invocations[0]?.args).toEqual(codex.launch(['exec', 'fix it']));
  });

  describe('with a native login selected', () => {
    const nativeCodex = codex.authModes.find(
      (mode): mode is NativeLoginAuthMode => mode.kind === 'native-login',
    );

    it('runs an account command with the login arguments and no agent wrapper', () => {
      const mode = nativeCodex ?? failMissing();
      saveBox({ agents: ['codex'], auth: [selection('codex', mode)] });
      launchBox(services({}), options({ command: ['login', '--device-auth'] }), codex);
      expect(recorder.invocations[0]?.args).toEqual([
        'codex',
        ...(mode.guestArgs ?? []),
        'login',
        '--device-auth',
      ]);
      expect(recorder.invocations[0]?.user).toBe('1000:1000');
    });

    it('puts the login arguments before the agent arguments for other commands', () => {
      const mode = nativeCodex ?? failMissing();
      saveBox({ agents: ['codex'], auth: [selection('codex', mode)] });
      launchBox(services({}), options({ command: ['exec', 'task'] }), codex);
      const args = recorder.invocations[0]?.args ?? [];
      const guestArgs = mode.guestArgs ?? [];
      expect(guestArgs.length).toBeGreaterThan(0);
      expect(args.slice(-guestArgs.length - 2)).toEqual([...guestArgs, 'exec', 'task']);
    });

    it('does not treat an account command name as one when the mode declares none', () => {
      const cursorLogin = cursor.authModes.find(
        (mode): mode is NativeLoginAuthMode => mode.kind === 'native-login',
      );
      saveBox({ agents: ['cursor'], auth: [selection('cursor', cursorLogin ?? failMissing())] });
      launchBox(services({}), options({ command: ['login'] }), cursor);
      expect(recorder.invocations[0]?.args).toEqual(cursor.launch(['login']));
    });

    it('prepares the guest authentication before a one-shot agent run', () => {
      const mode = cursor.authModes.find(
        (candidate): candidate is NativeLoginAuthMode => candidate.kind === 'native-login',
      );
      saveBox({ agents: ['cursor'], auth: [selection('cursor', mode ?? failMissing())] });
      launchBox(services({}), options({ command: ['--print', 'hi'] }), cursor);
      const prepare = mode?.prepareGuest ?? [];
      const ran = recorder.execs.find((exec) => exec.argv.join('\0') === prepare.join('\0'));
      expect(prepare.length).toBeGreaterThan(0);
      expect(ran?.env.HOME).toBe(GUEST_HOME);
      expect(recorder.invocations).toHaveLength(1);
    });

    it('stops without handing off when preparing the guest authentication fails', () => {
      const mode = cursor.authModes.find(
        (candidate): candidate is NativeLoginAuthMode => candidate.kind === 'native-login',
      );
      const prepare = mode?.prepareGuest ?? [];
      saveBox({ agents: ['cursor'], auth: [selection('cursor', mode ?? failMissing())] });
      const failing = services({ failing: (argv) => argv.join('\0') === prepare.join('\0') });
      expect(() => launchBox(failing, options({ command: ['--print'] }), cursor)).toThrow(
        'Could not prepare the selected agent authentication inside the box.',
      );
      expect(recorder.invocations).toEqual([]);
      expect(recorder.replaced).toEqual([]);
      expect(recorder.ran).toEqual([]);
    });

    it('replaces the CLI process for an account command on a terminal', () => {
      const mode = nativeCodex ?? failMissing();
      saveBox({ agents: ['codex'], auth: [selection('codex', mode)] });
      const status = launchBox(
        services({ terminal: true }),
        options({ command: ['login'], noTty: false }),
        codex,
      );
      expect(status).toBe(7);
      expect(recorder.replaced).toEqual([['smolvm', 'exec', 'fixture']]);
      expect(recorder.ran).toEqual([]);
    });
  });
});

const failure = (action: () => void): Error => {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }

    throw new Error(`Expected an Error, got ${String(error)}.`, { cause: error });
  }

  throw new Error('Expected the launch to fail.');
};

/**
 * Publishes image metadata naming the given install identities, without a pack.
 */
const installImage = (abxHome: string, selection: string): void => {
  const directory = join(abxHome, 'images');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const metadata = {
    version: 2,
    directory: 'template-abc123',
    digest: 'a'.repeat(64),
    selection,
    guestArch: 'arm64',
    artifactDigest: 'b'.repeat(64),
  };
  writeFileSync(join(directory, 'current.json'), JSON.stringify(metadata) + '\n', { mode: 0o600 });
};

const failMissing = (): never => {
  throw new Error('The adapter fixture lost its native login mode.');
};

const selection = (agent: 'codex' | 'cursor', mode: NativeLoginAuthMode) => ({
  agent,
  provider: mode.provider,
  mode: mode.mode,
  from: 'native://guest',
});

const options = (overrides: Partial<LaunchOptions>): LaunchOptions => ({
  allowedHosts: [],
  root: false,
  noTty: true,
  scratch: true,
  command: [],
  ...overrides,
});

type SaveOptions = Partial<Pick<Box, 'name' | 'agents' | 'auth'>>;

const saveBox = (details: SaveOptions): Box => {
  const workspaceId = registerWorkspace(home, workspace);
  const created = newBox({
    name: details.name ?? BOX,
    workspaceId,
    base: null,
    workspacePath: workspace,
    template: 'template-fixture',
    network: OFFLINE,
    agents: details.agents ?? [],
    bindings: [],
    auth: details.auth,
  });
  const box = storeBox(home, { ...created, ready: true });
  current = { box, status: runningStatus(box) };
  return box;
};

const runningStatus = (box: Box): FakeStatus => ({
  name: machineName(box),
  state: 'running',
  reportedState: 'running',
  labels: boxLabels(box),
  network: false,
  hosts: [],
  ...mountedStatus(box),
  ports: 0,
  credentials: [],
  additionalEgress: false,
  hostAttachments: false,
});

type ServiceOptions = {
  failing?: (argv: ReadonlyArray<string>) => boolean;
  status?: number;
  terminal?: boolean;
};

const services = (
  settings: ServiceOptions,
): LaunchServices & { openHost: () => ReturnType<typeof host> } => ({
  openHost: () => host(settings),
  replace: (argv) => {
    recorder.replaced.push(argv.split('\0').filter((part) => part !== ''));
    return 7;
  },
  run: (invocation) => {
    recorder.ran.push([invocation.binary, ...invocation.args]);
    return settings.status ?? 7;
  },
  hasTerminal: () => settings.terminal ?? false,
});

const unexpected = (): never => {
  throw new Error('The launch attempted an unexpected machine command.');
};

const host = (settings: ServiceOptions) => {
  const status = current?.status;
  const vm: FakeVm = {
    start: unexpected,
    stop: unexpected,
    copyTo: unexpected,
    copyFrom: unexpected,
    refreshCredential: unexpected,
    removeCredential: unexpected,
    exec: (argv, execOptions) => {
      recorder.execs.push({
        argv,
        user: execOptions?.user,
        env: { ...execOptions?.env },
      });
      return settings.failing?.(argv) ? NOT_OK : OK;
    },
    invocation: (args, execOptions): Invocation => {
      recorder.invocations.push({
        args,
        user: execOptions.user,
        env: { ...execOptions.env },
      });
      return { binary: 'smolvm', args: ['exec', 'fixture'], env: {} };
    },
  };
  const backend: FakeSmolvm = {
    create: unexpected,
    setLabel: unexpected,
    disableNetwork: unexpected,
    pack: unexpected,
    delete: unexpected,
    list: () => (status ? [status] : []),
    machine: (name) => {
      expect(name).toBe(status?.name ?? '');
      return vm;
    },
    status: (name) => (name === status?.name ? status : undefined),
    networkEvidence: (observed) => expectedNetEvidence(OFFLINE, observed, sharedMounts(observed)),
  };
  return { home, backend, lock: LOCK };
};
