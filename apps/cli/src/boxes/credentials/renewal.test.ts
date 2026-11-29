import type { AgentSelection } from '@agent-box/auth';
import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { bindsCredential, HostGrantRejectedError } from '@agent-box/agent-api';
import * as platform from '@agent-box/host-platform';
import { detectHostTarget } from '@agent-box/host-platform';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { PINNED_BACKEND } from '@agent-box/smolvm';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
vi.mock('@agent-box/host-platform', { spy: true });
vi.mock('node:os', { spy: true });
vi.mock('../../auth/host-login/profiles.ts', { spy: true });
vi.mock('../../auth/verification/machine-scope.ts', () => ({ machineScope: () => 'a'.repeat(64) }));
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAgent, storedAuthMode } from '../../agents.ts';
import * as profiles from '../../auth/host-login/profiles.ts';
import { authReceipt, writeReceipt } from '../../auth/verification/receipt.ts';
import { assertLockLocation, LOCK } from '../../lock.fixture.ts';
import { registerWorkspace } from '../../workspaces/workspaces.fixture.ts';
import { boxLabels, machineName } from '../machine.ts';
import { mountedStatus, sharedMounts, storeBox } from '../state.fixture.ts';
import { newBox, requireBox, withBoxLock } from '../state.ts';
import { refreshBoxCredentials, revokeBoxCredential } from './credential-actions.ts';
import {
  boxRenewalStatus,
  recordPassStore,
  recordRenewal,
  recordWorker,
  renewalLock,
} from './renewal-status.ts';
import { renewBoxOnce, runRenewalWorker } from './renewal.ts';
import { scheduleRenewal } from './schedule-renewal.ts';

const REPO = 'f595a3ab-27b9-4c10-8903-f03cb3670263';
const TEMPLATE = 'template-Ab1234';
const FIXTURE_BEARER = 'fixture-bearer';
const CODEX: AgentSelection = {
  agent: 'codex',
  mode: 'device',
  provider: 'openai',
  from: 'host-login://codex/work/test-account',
};
const policy = { mode: 'restricted' as const, hosts: ['chatgpt.com'] };
const MODE = storedAuthMode(CODEX);
if (!bindsCredential(MODE)) {
  throw new Error('The Codex fixture must select a host credential mode.');
}

const binding = MODE.credential;
const unused = (): never => {
  throw new Error('Unexpected command');
};
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'abx-revoke-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('revoking a single box credential', () => {
  it('preserves a pending revocation across failure and completes after recovery', () => {
    const box = storeBox(
      home,
      newBox({
        workspaceId: REPO,
        name: 'rotation',
        workspacePath: '/src/app',
        base: '1'.repeat(40),
        template: TEMPLATE,
        network: policy,
        agents: ['codex'],
        bindings: [binding],
        auth: [CODEX],
      }),
    );
    const status: FakeStatus = {
      name: machineName(box),
      labels: boxLabels(box),
      state: 'running',
      reportedState: 'running',
      network: true,
      hosts: ['=chatgpt.com'],
      credentials: [
        { name: binding.name, env: binding.env, hosts: policy.hosts, extraAuthority: false },
      ],
      ...mountedStatus(box),
      ports: 0,
      additionalEgress: false,
      hostAttachments: false,
    };
    let fail = true;
    const vm: FakeVm = {
      start: unused,
      exec: unused,
      stop: () => {
        status.state = 'stopped';
      },
      copyTo: unused,
      copyFrom: unused,
      invocation: unused,
      refreshCredential: unused,
      removeCredential: (name) => {
        expect(name).toBe(binding.name);
        expect(requireBox(home, REPO, box.name).revoking).toBe('codex');
        if (fail) {
          throw new Error('Interruption');
        }

        status.credentials = [];
      },
    };
    const backend: FakeSmolvm = {
      machine: () => vm,
      status: () => status,
      create: unused,
      delete: unused,
      list: unused,
      setLabel: unused,
      disableNetwork: unused,
      pack: unused,
      networkEvidence: () => expectedNetEvidence(policy, status, sharedMounts(status)),
    };
    const host = { home, backend, lock: LOCK };
    expect(() => revokeBoxCredential(host, box, 'codex')).toThrow('could not be confirmed');
    expect(status.state).toBe('stopped');
    const pending = requireBox(home, REPO, box.name);
    expect(pending.revoking).toBe('codex');
    fail = false;
    revokeBoxCredential(host, pending, 'codex');
    const complete = requireBox(home, REPO, box.name);
    expect(complete.bindings).toEqual([]);
    expect(complete.auth).toEqual([]);
    expect(complete.revoking).toBeUndefined();
  });
});

describe('background renewal', () => {
  it('keys the per-machine renewal lock by the scratch workspace id', () => {
    const { box, host } = renewableBox();
    const workspaceId = registerWorkspace(home, join(home, 'scratch-folder'));
    const directory = join(home, 'locks', 'workspaces', workspaceId);
    const scratch = storeBox(home, { ...box, workspaceId, base: null });

    const acquired: Array<string> = [];
    const lock = {
      acquire: (path: string) => {
        assertLockLocation(path);
        acquired.push(path);
        return -1;
      },
      release: unused,
    };
    const cwd = process.cwd();
    try {
      runRenewalWorker({ ...host, lock }, workspaceId, scratch.name, scratch.id);
    } finally {
      process.chdir(cwd);
    }

    expect(acquired).toEqual([join(directory, scratch.id + '.renew.lock')]);
  });

  it('uses Darwin sleep with an explicit environment for the renewal poll', () => {
    const { box, host } = renewableBox();
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
      pid: 0,
      output: [],
      stdout: '',
      stderr: '',
      status: 1,
      signal: null,
    });
    const cwd = process.cwd();
    try {
      runRenewalWorker(host, box.workspaceId, box.name, box.id);
      expect(spawn.mock.calls).toEqual([
        ['/bin/sleep', ['60'], { cwd: '/', env: {}, stdio: 'ignore' }],
      ]);
    } finally {
      process.chdir(cwd);
      spawn.mockRestore();
    }
  });

  it('starts the macOS and Linux workers with the recorded box identity and explicit environment', () => {
    const box = {
      ...newBox({
        workspaceId: REPO,
        name: 'watch',
        workspacePath: '/src/app',
        base: '1'.repeat(40),
        template: TEMPLATE,
        network: policy,
        agents: ['codex'],
        auth: [CODEX],
        bindings: [binding],
      }),
      transcripts: '/abx-test/watch/transcripts',
    };
    const darwin = detectHostTarget('darwin', 'arm64');
    const linux = detectHostTarget('linux', 'arm64');
    const accountHome = vi.spyOn(os, 'homedir').mockReturnValue('/Users/fixture');
    const linuxAccount = vi
      .spyOn(platform, 'currentAccount')
      .mockReturnValue({ ...os.userInfo(), homedir: '/home/fixture' });
    const fixtureEnv = {
      ABX_SMOLVM: '/fixture/bin/smolvm',
      ABX_SMOLVM_STATE_DIR: '/fixture/state',
      OPENAI_API_KEY: 'synthetic-unrelated-key',
    };
    const previous = Object.keys(fixtureEnv).map((key) => [key, process.env[key]] as const);
    const calls: Array<[string, string]> = [];
    const spawnWorker = (args: string, env: string): number => {
      calls.push([args, env]);
      return 0;
    };
    try {
      delete process.env.ABX_SMOLVM;
      delete process.env.ABX_SMOLVM_STATE_DIR;
      process.env.OPENAI_API_KEY = fixtureEnv.OPENAI_API_KEY;
      scheduleRenewal({ home, spawnWorker, target: darwin }, { ...box, auth: [] });
      expect(calls).toEqual([]);
      scheduleRenewal({ home, spawnWorker, target: darwin }, box);
      scheduleRenewal({ home, spawnWorker, target: linux }, box);

      Object.assign(process.env, fixtureEnv);
      scheduleRenewal({ home, spawnWorker, target: darwin }, box);
      scheduleRenewal({ home, spawnWorker, target: linux }, box);

      const args = ['abx', '_renew-box', REPO, 'watch', box.id, ''].join('\0');
      const env = ['HOME=/Users/fixture', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'ABX_HOME=' + home];
      const linuxEnv = [
        'HOME=/home/fixture',
        'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
        'ABX_HOME=' + home,
      ];
      expect(calls).toEqual([
        [args, [...env, ''].join('\0')],
        [args, [...linuxEnv, ''].join('\0')],
        [
          args,
          [
            ...env,
            'ABX_SMOLVM=/fixture/bin/smolvm',
            'ABX_SMOLVM_STATE_DIR=/fixture/state',
            '',
          ].join('\0'),
        ],
        [
          args,
          [
            ...linuxEnv,
            'ABX_SMOLVM=/fixture/bin/smolvm',
            'ABX_SMOLVM_STATE_DIR=/fixture/state',
            '',
          ].join('\0'),
        ],
      ]);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }

      accountHome.mockRestore();
      linuxAccount.mockRestore();
    }
  });

  it('uses the selected Linux platform for refresh, worker resolution and locked delivery', () => {
    const target = detectHostTarget('linux', 'x64');
    const { host, box, refreshes } = renewableBox(target);
    const selected = { ...host, target };
    const resolve = vi.spyOn(profiles, 'resolveHostProfile').mockReturnValue({
      token: FIXTURE_BEARER,
      expiresAt: Date.now() + 600_000,
    });
    const current = vi
      .spyOn(profiles, 'withCurrentHostToken')
      .mockImplementation((_profile, token, deliver) => {
        expect(token).toBe(FIXTURE_BEARER);
        deliver();
        return true;
      });
    try {
      withBoxLock(host.lock, home, { workspaceId: REPO, name: box.name }, () =>
        refreshBoxCredentials(selected, box, 'codex'),
      );
      expect(renewBoxOnce(selected, box)).toBe(true);
      expect(resolve.mock.calls.map(([profile]) => profile.target)).toEqual([target, target]);
      expect(current.mock.calls.map(([profile]) => profile.target)).toEqual([target, target]);
      expect(refreshes).toEqual([binding.name, binding.name]);
    } finally {
      resolve.mockRestore();
      current.mockRestore();
    }
  });

  it('separates a lost worker from the recorded lifetime of its last delivered authority', () => {
    const { host, box } = renewableBox(detectHostTarget('linux', 'x64'));
    recordRenewal(host, box, 'codex', { state: 'delivered', expiresAt: Date.now() - 1 });
    // A stale PID file cannot attest a live lock owner.
    recordWorker(host, box, 4000);
    writeFileSync(renewalLock(home, box), '', { mode: 0o600 });
    const report = boxRenewalStatus(host, box);
    expect(report.worker).toBe('not-running');
    expect(report.credentials[0]?.state).toBe('authority-expired');
    expect(report.action).toContain('renew the host login');
  });

  it.each([
    ['provider-unavailable', new Error('synthetic private provider detail')],
    ['authority-expired', new profiles.HostAuthorityExpiredError()],
  ] as const)(
    'stops the verified Linux box on %s without publishing a credential',
    (reason, error) => {
      const { host, box, refreshes } = renewableBox(detectHostTarget('linux', 'x64'));
      const failed = testRuntime(() => {
        throw error;
      });
      expect(renewBoxOnce(host, box, failed)).toBe(false);
      const report = boxRenewalStatus(host, box);
      expect(report.machine).toBe('stopped');
      expect(report.credentials[0]?.state).toBe(reason);
      expect(JSON.stringify(report)).not.toContain(error.message);
      expect(refreshes).toEqual([]);
    },
  );

  it('renews the verified Linux pass binding and suspends delivery when its agent disappears', () => {
    const selection = { ...CODEX, mode: 'api-key', from: 'pass://qualification/test' };
    const { host, box, vm } = renewableBox(detectHostTarget('linux', 'x64'), selection);
    const runtimeDir = join(home, 'run-user-test');
    mkdirSync(runtimeDir, { mode: 0o700 });
    const agentSession = join(runtimeDir, 'test-provider');
    writeFileSync(agentSession, 'synthetic-A');
    const capture = vi.fn<() => string>(() => readFileSync(agentSession, 'utf8'));
    const runtime = {
      ...testRuntime(unused),
      provider: { platform: 'linux', capture, prompt: unused },
    };
    const refresh = vi.spyOn(vm, 'refreshCredential');
    const spawnWorker = vi.fn<(args: string, env: string) => number>().mockReturnValue(0);
    scheduleRenewal({ ...host, spawnWorker }, box);
    expect(spawnWorker).toHaveBeenCalledOnce();

    // An already-running box may have started from a different store before this information was recorded.
    expect(renewBoxOnce(host, box, runtime)).toBe(true);
    expect(capture).not.toHaveBeenCalled();
    expect(boxRenewalStatus(host, box).credentials[0]?.state).toBe('session-store');

    try {
      vi.stubEnv('PASSWORD_STORE_DIR', '/private/session-only');
      recordPassStore(host, box, 'codex');
      expect(renewBoxOnce(host, box, runtime)).toBe(true);
      expect(capture).not.toHaveBeenCalled();
      for (const key of ['PASSWORD_STORE_DIR', 'GNUPGHOME', 'XDG_CONFIG_HOME']) {
        vi.stubEnv(key, undefined);
      }

      recordPassStore(host, box, 'codex');
      expect(renewBoxOnce(host, box, runtime)).toBe(true);
      writeFileSync(agentSession, 'synthetic-B');
      expect(renewBoxOnce(host, box, runtime)).toBe(true);
      expect(refresh.mock.calls).toEqual([
        ['openai', { OPENAI_API_KEY: 'synthetic-A' }],
        ['openai', { OPENAI_API_KEY: 'synthetic-B' }],
      ]);
      rmSync(runtimeDir, { recursive: true });
      expect(renewBoxOnce(host, box, runtime)).toBe(false);
      const report = boxRenewalStatus(host, box);
      expect(report.machine).toBe('stopped');
      expect(report.credentials[0]?.state).toBe('provider-unavailable');
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(report)).not.toContain('synthetic');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('drops a resolved bearer when the binding is revoked during lookup', () => {
    const { box, host, held, refreshes, removals } = renewableBox();
    const runtime = testRuntime(() => {
      expect(held.size).toBe(0);
      withBoxLock(host.lock, home, { workspaceId: REPO, name: box.name }, () => {
        revokeBoxCredential(host, requireBox(home, REPO, box.name), 'codex');
      });
      return FIXTURE_BEARER;
    });
    const active = renewBoxOnce(host, box, runtime);
    expect(active).toBe(false);
    expect(removals).toEqual([binding.name]);
    expect(refreshes).toEqual([]);
    expect(held.size).toBe(0);
  });

  it('rechecks verification evidence immediately before updating the backend', () => {
    const { box, host, held, receipt, refreshes } = renewableBox();
    const runtime = testRuntime(() => {
      expect(held.size).toBe(0);
      rmSync(receipt);
      return FIXTURE_BEARER;
    });
    expect(() => renewBoxOnce(host, box, runtime)).toThrow('authentication is unavailable');
    expect(refreshes).toEqual([]);
    expect(held.size).toBe(0);
  });

  it('delivers under the box and template locks and stops when the machine is gone', () => {
    const { box, host, held, refreshes, deleteMachine } = renewableBox();
    const runtime = testRuntime(() => {
      expect(held.size).toBe(0);
      return FIXTURE_BEARER;
    });
    const active = renewBoxOnce(host, box, runtime);
    expect(active).toBe(true);
    expect(refreshes).toEqual([binding.name]);

    deleteMachine();
    expect(renewBoxOnce(host, box, testRuntime(unused))).toBe(false);
  });

  it('skips a bearer that another profile refresh superseded', () => {
    const { box, host, refreshes } = renewableBox();
    const runtime = testRuntime(
      () => FIXTURE_BEARER,
      (_profile, token) => {
        expect(token).toBe(FIXTURE_BEARER);
        return false;
      },
    );
    expect(renewBoxOnce(host, box, runtime)).toBe(true);
    expect(refreshes).toEqual([]);
  });

  it('revokes a matching binding after the native authority rejects its grant', () => {
    const { box, host, held, refreshes, removals } = renewableBox();
    const runtime = testRuntime(() => {
      expect(held.size).toBe(0);
      throw new HostGrantRejectedError('Synthetic invalid grant');
    });
    const active = renewBoxOnce(host, box, runtime);
    expect(active).toBe(false);
    expect(removals).toEqual([binding.name]);
    expect(refreshes).toEqual([]);
  });
});

type TestRuntime = NonNullable<Parameters<typeof renewBoxOnce>[2]>;

const testRuntime = (
  resolve: () => string,
  withCurrentToken: TestRuntime['withCurrentToken'] = (_profile, _token, deliver) => {
    deliver();
    return true;
  },
): TestRuntime => ({
  resolve: () => ({ token: resolve(), expiresAt: Date.now() + 600_000 }),
  withCurrentToken,
});

const renewableBox = (target = detectHostTarget(), selection = CODEX) => {
  const mode = storedAuthMode(selection);
  if (!bindsCredential(mode)) {
    throw new Error('Expected a bound mode.');
  }

  const credential = mode.credential;
  const network = { mode: 'restricted' as const, hosts: [credential.host] };
  const initial = newBox({
    workspaceId: REPO,
    name: 'watch',
    workspacePath: '/src/app',
    base: '1'.repeat(40),
    template: TEMPLATE,
    network,
    agents: ['codex'],
    auth: [selection],
    bindings: [credential],
  });
  const box = storeBox(home, { ...initial, ready: true });
  const receipt = installEvidence(target, mode);
  const status: FakeStatus = {
    name: machineName(box),
    labels: boxLabels(box),
    state: 'running',
    reportedState: 'running',
    network: true,
    hosts: ['=' + credential.host],
    credentials: [
      { name: credential.name, env: credential.env, hosts: network.hosts, extraAuthority: false },
    ],
    ...mountedStatus(box),
    ports: 0,
    additionalEgress: false,
    hostAttachments: false,
  };
  const held = new Map<number, string>();
  let descriptor = 0;
  let present = true;
  const refreshes: Array<string> = [];
  const removals: Array<string> = [];
  const vm: FakeVm = {
    start: unused,
    exec: unused,
    stop: () => {
      status.state = 'stopped';
    },
    copyTo: unused,
    copyFrom: unused,
    invocation: unused,
    refreshCredential: (name) => {
      expect(Array.from(held.values())).toEqual([`${box.name}.lock`, `${TEMPLATE}.auth.lock`]);
      refreshes.push(name);
    },
    removeCredential: (name) => {
      removals.push(name);
      status.credentials = [];
    },
  };
  const backend: FakeSmolvm = {
    identity: PINNED_BACKEND,
    machine: () => vm,
    status: () => (present ? status : undefined),
    create: unused,
    delete: unused,
    list: unused,
    setLabel: unused,
    disableNetwork: unused,
    pack: unused,
    networkEvidence: () => expectedNetEvidence(network, status, sharedMounts(status)),
  };
  const lock = {
    acquire: (path: string) => {
      assertLockLocation(path);
      descriptor += 1;
      held.set(descriptor, path.split('/').at(-1) ?? '');
      return descriptor;
    },
    release: (fd: number) => {
      expect(held.delete(fd)).toBe(true);
    },
  };
  const deleteMachine = (): void => {
    present = false;
  };
  return {
    vm,
    box,
    host: { home, backend, lock, target },
    held,
    receipt,
    refreshes,
    removals,
    deleteMachine,
  };
};

const installEvidence = (
  target: ReturnType<typeof detectHostTarget>,
  mode: typeof MODE,
): string => {
  const agent = getAgent(CODEX.agent);
  if (!agent) {
    throw new Error('Missing Codex test adapter.');
  }

  const directory = join(home, 'images', TEMPLATE);
  mkdirSync(directory, { recursive: true });

  const image = 'synthetic renewal test image';
  const digest = createHash('sha256').update(image).digest('hex');
  writeFileSync(join(directory, 'base.smolmachine'), image);

  const receipt = authReceipt(
    { home, target, backend: { identity: PINNED_BACKEND } },
    TEMPLATE,
    agent,
    mode,
  );
  writeReceipt(receipt, digest);
  return receipt.path;
};
