import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { detectHostTarget } from '@agent-box/host-platform';
import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Box, PlannedBox } from './state.ts';

import { requireAgent } from '../agents.ts';
import { writeAuthConfig } from '../auth/config.ts';
import { assertLockLocation, LOCK } from '../lock.fixture.ts';
import { checkFixedOptions, planBox } from './creation-plan.ts';
import { openGitBox, openOrCreateBox } from './lifecycle.ts';
import { boxLabels, machineName } from './machine.ts';
import { ensureTestWorkspace, mountedStatus, storeBox } from './state.fixture.ts';
import { archiveBox, boxDirectory, newBox, requireBox, withBoxLock } from './state.ts';
import { makeBackend } from './stop.fixture.ts';
import { transcriptRoot } from './transcripts.ts';

const REPO_ID = '9bb15ab2-d72e-4bc4-b4a3-112cc35ad117';
const SCRATCH_ID = '4f1c2a9e-0b7d-4c3e-9a51-6d2e8f7b1c04';
const BASE = '21a24c1cc8290d064cf50d8f432f1d9ca3f234f2';
const BOX = 'incomplete';
const DEFAULT_OPTIONS = {
  mode: undefined,
  allowedHosts: [],
  agents: undefined,
  primary: undefined,
};
const START_FAILURES = [
  { lease: false, interrupted: false },
  { lease: true, interrupted: false },
  { lease: false, interrupted: true },
  { lease: true, interrupted: true },
];

describe('planBox', () => {
  it('records the repository root of a Git box as its workspace', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-plan-'));
    try {
      writeImageFixture(home);
      const repo = {
        root: '/src/app',
        gitDir: home,
        commonDir: home,
        base: BASE,
        objects: home,
        branch: 'refs/heads/main',
        format: 'sha1' as const,
      };
      const backend = mockBackend(emptyStatus(), []);
      const context = {
        target: detectHostTarget('darwin', 'arm64'),
        home,
        repo,
        workspaceId: REPO_ID,
        kind: 'git' as const,
        backend,
        lock: LOCK,
      };
      const { box } = planBox(context, BOX, { ...DEFAULT_OPTIONS, mode: 'off' });
      expect(box.workspacePath).toBe('/src/app');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('planBox account connectors', () => {
  const claude = requireAgent('claude');
  const LOGIN = { agent: 'claude' as const, provider: 'anthropic', mode: 'login' };
  const plan = (
    config: { from?: string; connectors: Array<'claude'> },
    connectors?: boolean,
  ): Box | PlannedBox => {
    const home = mkdtempSync(join(tmpdir(), 'abx-plan-connectors-'));
    vi.stubEnv('ABX_HOME', home);
    try {
      // Writing the config first opens the empty home, which gives it the abx layout marker.
      const agents = config.from ? [{ ...LOGIN, from: config.from }] : [];
      writeAuthConfig({ agents, github: [], connectors: config.connectors });
      writeImageFixture(home);
      const context = {
        target: detectHostTarget('darwin', 'arm64'),
        home,
        repo: null,
        workspaceId: SCRATCH_ID,
        kind: 'scratch' as const,
        directory: home,
        backend: mockBackend(emptyStatus(), []),
        lock: LOCK,
      };
      return planBox(context, BOX, { ...DEFAULT_OPTIONS, primary: claude, connectors }).box;
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  };

  it('allows the connector proxy only when connectors are on for the in-guest login', () => {
    const on = plan({ from: 'native://guest', connectors: ['claude'] });
    expect(on.connectors).toEqual(['claude']);
    expect(on.network.hosts).toContain('mcp-proxy.anthropic.com');

    const off = plan({ from: 'native://guest', connectors: [] });
    expect(off.connectors).toBeUndefined();
    expect(off.network.hosts).not.toContain('mcp-proxy.anthropic.com');
  });

  it('lets --connectors and --no-connectors override the saved setting', () => {
    expect(
      plan({ from: 'native://guest', connectors: ['claude'] }, false).connectors,
    ).toBeUndefined();
    const forced = plan({ from: 'native://guest', connectors: [] }, true);
    expect(forced.connectors).toEqual(['claude']);
    expect(forced.network.hosts).toContain('mcp-proxy.anthropic.com');
  });

  it('records connectors but allows nothing extra for a login that cannot load them', () => {
    const box = plan({ connectors: ['claude'] });
    expect(box.connectors).toEqual(['claude']);
    expect(box.network.hosts).toEqual(['api.anthropic.com']);
  });

  it('keeps connectors fixed once the box exists', () => {
    const box = { ...plan({ from: 'native://guest', connectors: ['claude'] }), transcripts: '/t' };
    const options = { ...DEFAULT_OPTIONS, primary: claude };
    expect(() => checkFixedOptions(box, { ...options, connectors: true })).not.toThrow();
    expect(() => checkFixedOptions(box, { ...options, connectors: false })).toThrow(
      'Account connectors are fixed when a box is created.',
    );
  });
});

describe('openOrCreateBox', () => {
  it('rejects a Git box opened from a scratch workspace with the same id', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-kind-'));
    try {
      storeBox(
        home,
        newBox({
          name: BOX,
          workspaceId: REPO_ID,
          workspacePath: home,
          base: BASE,
          template: 'template-fixture',
          network: networkPolicy('off', []),
          agents: [],
          bindings: [],
        }),
      );
      const backend = makeBackend([], []);
      const context = {
        home,
        repo: null,
        workspaceId: REPO_ID,
        kind: 'scratch' as const,
        directory: home,
        backend,
        lock: LOCK,
      };
      expect(() => openOrCreateBox(context, BOX, DEFAULT_OPTIONS)).toThrow(
        'does not belong to this kind of workspace',
      );
      expect(() => openGitBox(context, BOX)).toThrow('does not belong to this kind of workspace');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('preserves an incomplete machine with existing files in /work', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-incomplete-'));
    try {
      const saved = storeBox(
        home,
        newBox({
          name: BOX,
          workspaceId: REPO_ID,
          workspacePath: home,
          base: BASE,
          template: 'template-fixture',
          network: networkPolicy('off', []),
          agents: [],
          bindings: [],
        }),
      );
      const status: FakeStatus = {
        name: machineName(saved),
        state: 'running',
        reportedState: 'running',
        labels: boxLabels(saved),
        network: false,
        hosts: [],
        ...mountedStatus(saved),
        ports: 0,
        credentials: [],
        additionalEgress: false,
        hostAttachments: false,
      };
      const commands: Array<string> = [];
      const backend = mockBackend(status, commands);
      const repo = {
        root: home,
        gitDir: home,
        commonDir: home,
        base: BASE,
        objects: home,
        branch: 'refs/heads/main',
        format: 'sha1' as const,
      };
      const context = {
        home,
        repo,
        workspaceId: REPO_ID,
        kind: 'git' as const,
        backend,
        lock: LOCK,
      };
      expect(() => openOrCreateBox(context, BOX, DEFAULT_OPTIONS)).toThrow('disk was preserved');
      expect(commands).toEqual(['test', 'find']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('creates an empty scratch VM once, reopens its disk and recreates it after rm', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-scratch-box-'));
    try {
      const workspaceId = SCRATCH_ID;
      const image = writeImageFixture(home);
      // Directories left by a crash between mkdir and box.json: an empty one and one with output.
      const workspace = ensureTestWorkspace(home, workspaceId, 'scratch');
      const empty = join(workspace, 'boxes', `${BOX}-0000aaaa`);
      const used = join(workspace, 'boxes', `${BOX}-0000bbbb`);
      mkdirSync(join(empty, 'transcripts'), { recursive: true, mode: 0o700 });
      mkdirSync(join(used, 'transcripts'), { recursive: true, mode: 0o700 });
      writeFileSync(join(used, 'transcripts', 'orphan.jsonl'), '{}\n');
      const commands: Array<string> = [];
      const status: FakeStatus = {
        name: '',
        state: 'created',
        reportedState: 'created',
        labels: {},
        network: false,
        hosts: [],
        mounts: 0,
        sharedFolders: [],
        ports: 0,
        credentials: [],
        additionalEgress: false,
        hostAttachments: false,
      };
      const backend = mockBackend(status, commands, '');
      const vm = backend.machine('');
      const launch = (): Box =>
        withBoxLock(
          LOCK,
          home,
          { workspaceId, name: BOX },
          () =>
            openOrCreateBox(
              {
                target: detectHostTarget('darwin', 'arm64'),
                home,
                repo: null,
                workspaceId,
                kind: 'scratch',
                directory: home,
                backend,
                lock: LOCK,
              },
              BOX,
              DEFAULT_OPTIONS,
            ).box,
        );
      backend.list = () => (status.name ? [status] : []);
      backend.machine = () => ({
        ...vm,
        start: () => {
          status.state = 'running';
          commands.push('start');
        },
      });
      backend.create = (name, spec) => {
        expect(status.name).toBe('');
        expect(spec.source).toEqual({ from: image });
        expect(spec.size).toBeUndefined();
        expect(spec.network).toEqual({ mode: 'off' });
        const saved = requireBox(home, workspaceId, BOX);
        expect(saved.base).toBeNull();
        expect(saved.workspacePath).toBe(home);
        expect(saved.ready).toBe(false);
        status.name = name;
        status.labels = boxLabels(saved);
        expect(spec.labels).toEqual(status.labels);
        const shared = transcriptRoot(home, saved);
        expect(saved.transcripts).toBe(
          join(realpathSync(boxDirectory(home, saved)), 'transcripts'),
        );
        expect(saved.transcripts).toBe(realpathSync(shared));
        expect(statSync(shared).mode & 0o777).toBe(0o700);
        expect(spec.mounts).toEqual([{ host: saved.transcripts, guest: '/abx/transcripts' }]);
        Object.assign(status, mountedStatus(saved));
      };
      backend.setLabel = (name, label, value) => {
        expect(name).toBe(status.name);
        expect([label, value]).toEqual(['agent-box.ready', 'true']);
        status.labels[label] = value;
      };

      const ready = launch();
      chmodSync(ready.transcripts, 0o770);
      expect(() => launch()).toThrow('with mode 0700');
      expect(statSync(ready.transcripts).mode & 0o777).toBe(0o770);
      chmodSync(ready.transcripts, 0o700);
      expect(ready.ready).toBe(true);
      expect(existsSync(empty)).toBe(false);
      expect(existsSync(used)).toBe(false);
      expect(
        existsSync(join(workspace, 'archive', `${BOX}-0000bbbb`, 'transcripts', 'orphan.jsonl')),
      ).toBe(true);
      expect(readdirSync(join(workspace, 'boxes'))).toEqual([`${BOX}-${ready.id.slice(0, 8)}`]);
      const link = ['chown', 'timeout'];
      expect(commands).toEqual(['start', ...link, 'test', 'find', ...link]);

      status.state = 'stopped';
      const context = {
        home,
        repo: null,
        workspaceId,
        kind: 'scratch' as const,
        backend,
        lock: LOCK,
      };
      expect(() => openGitBox(context, BOX)).toThrow('no Git base commit');
      expect(status.state).toBe('stopped');

      // A deleted share would stop smolvm from starting the machine, so it is recreated first.
      rmSync(ready.transcripts, { recursive: true });
      expect(launch()).toEqual(ready);
      expect(statSync(ready.transcripts).isDirectory()).toBe(true);
      expect(commands).toEqual(['start', ...link, 'test', 'find', ...link, 'start', ...link]);

      // After rm the name is free again: a new box gets a new id and a new directory.
      const archived = archiveBox(home, ready);
      Object.assign(status, { name: '', state: 'created', reportedState: 'created', labels: {} });
      const again = launch();
      expect(again.id).not.toBe(ready.id);
      expect(boxDirectory(home, again)).not.toBe(boxDirectory(home, ready));
      expect(again.transcripts.startsWith(realpathSync(join(workspace, 'boxes')))).toBe(true);
      expect(existsSync(join(archived, 'box.json'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('openGitBox', () => {
  it.each(START_FAILURES)(
    'finishes pending transcripts on the next open (lease: $lease, interrupted: $interrupted)',
    ({ lease, interrupted }) => {
      const home = mkdtempSync(join(tmpdir(), 'abx-transcript-retry-'));
      try {
        const network = lease
          ? networkPolicy('restricted', ['accounts.google.com'])
          : networkPolicy('off', []);
        const auth: Box['auth'] = lease
          ? [{ agent: 'agy', provider: 'google', mode: 'account', from: 'native://guest' }]
          : undefined;
        const saved = storeBox(home, {
          ...newBox({
            name: BOX,
            workspaceId: REPO_ID,
            workspacePath: home,
            base: BASE,
            template: 'template-Ab1234',
            network,
            agents: lease ? ['agy'] : [],
            bindings: [],
            auth,
            loginProfile: lease ? 'personal' : undefined,
          }),
          ready: true,
        });
        const status: FakeStatus = {
          ...emptyStatus(),
          name: machineName(saved),
          state: 'stopped',
          reportedState: 'stopped',
          labels: boxLabels(saved),
          network: lease,
          hosts: network.hosts.map((host) => '=' + host),
          ...mountedStatus(saved),
        };
        const commands: Array<string> = [];
        const backend = mockBackend(status, commands);
        let setupFails = !interrupted;
        const vm: FakeVm = {
          ...backend.machine(machineName(saved)),
          start: () => {
            commands.push('start');
            status.state = 'running';
            status.reportedState = 'running';
            if (interrupted) {
              throw new Error('Start interrupted.');
            }
          },
          exec: ([command], options) => {
            const phase = options?.stdin === undefined ? (command ?? '') : 'install lease';
            commands.push(phase);
            if (phase === 'timeout' && setupFails) {
              setupFails = false;
              return { code: 1, stdout: '', stderr: '' };
            }

            return { code: 0, stdout: '', stderr: '' };
          },
        };
        backend.machine = () => vm;
        const repo = {
          root: home,
          gitDir: home,
          commonDir: home,
          base: BASE,
          objects: home,
          branch: 'refs/heads/main',
          format: 'sha1' as const,
        };
        const context = {
          home,
          repo,
          workspaceId: REPO_ID,
          kind: 'git' as const,
          backend,
          lock: LOCK,
        };
        const open = () => openGitBox(context, BOX);
        expect(open).toThrow(
          interrupted ? 'Start interrupted' : 'Could not link agent transcripts',
        );
        expect(commands).toEqual(interrupted ? ['start'] : ['start', 'chown', 'timeout']);

        commands.length = 0;
        expect(open().vm).toBe(vm);
        expect(commands).toEqual(
          lease ? ['chown', 'timeout', 'install lease'] : ['chown', 'timeout'],
        );

        commands.length = 0;
        expect(open().vm).toBe(vm);
        expect(commands).toEqual([]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('prevents a credential-bound start while verification holds the template lock', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-busy-auth-'));
    const template = 'template-Ab1234';
    const network = networkPolicy('restricted', ['api.anthropic.com']);
    const binding = { name: 'anthropic', env: 'ANTHROPIC_API_KEY', host: network.hosts[0] ?? '' };
    const repo = {
      root: home,
      gitDir: home,
      commonDir: home,
      base: BASE,
      objects: home,
      branch: 'refs/heads/main',
      format: 'sha1' as const,
    };
    try {
      const details = {
        name: BOX,
        workspaceId: REPO_ID,
        workspacePath: home,
        base: BASE,
        template,
        network,
      };
      const saved = storeBox(home, {
        ...newBox({ ...details, agents: ['claude'], bindings: [binding] }),
        ready: true,
      });
      const backend = mockBackend(restrictedStatus(saved, binding), []);
      const acquire = (path: string): number => {
        assertLockLocation(path);
        expect(path).toBe(join(home, 'locks', 'images', `${template}.auth.lock`));
        return -1;
      };
      const lock = { acquire, release: LOCK.release };
      const context = { home, repo, workspaceId: REPO_ID, kind: 'git' as const, backend, lock };
      expect(() => openGitBox(context, BOX)).toThrow('Could not lock');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

const restrictedStatus = (
  saved: Box,
  binding: { name: string; env: string; host: string },
): FakeStatus => {
  return {
    name: machineName(saved),
    state: 'stopped',
    reportedState: 'stopped',
    labels: boxLabels(saved),
    network: true,
    hosts: ['=' + binding.host],
    ...mountedStatus(saved),
    ports: 0,
    credentials: [
      { name: binding.name, env: binding.env, hosts: [binding.host], extraAuthority: false },
    ],
    additionalEgress: false,
    hostAttachments: false,
  };
};

const emptyStatus = (): FakeStatus => ({
  name: '',
  state: 'created',
  reportedState: 'created',
  labels: {},
  network: false,
  hosts: [],
  mounts: 0,
  sharedFolders: [],
  ports: 0,
  credentials: [],
  additionalEgress: false,
  hostAttachments: false,
});

const reject = (): never => {
  throw new Error('Recovery attempted to change an ambiguous machine.');
};

const mockBackend = (
  status: FakeStatus,
  commands: Array<string>,
  workContents = '/work/unverified.txt\n',
): FakeSmolvm => {
  const vm: FakeVm = {
    start: reject,
    stop: reject,
    copyTo: reject,
    copyFrom: reject,
    invocation: reject,
    refreshCredential: reject,
    removeCredential: reject,
    exec: (argv) => {
      const name = argv[0] ?? '';
      commands.push(name);
      return { code: 0, stdout: name === 'find' ? workContents : '', stderr: '' };
    },
  };
  return {
    create: reject,
    setLabel: reject,
    disableNetwork: reject,
    pack: reject,
    delete: reject,
    list: () => [status],
    machine: () => vm,
    status: () => status,
    networkEvidence: (observed) => {
      const mode = observed.network ? 'restricted' : 'off';
      const hosts = observed.hosts.map((host) => host.slice(1));
      const mounts = observed.sharedFolders.map(({ host, guest }) => ({ host, guest }));
      return expectedNetEvidence(networkPolicy(mode, hosts), observed, mounts);
    },
  };
};

/**
 * Artifact digest of a Darwin ARM64 recipe with no agents. It changes with the guest bundles.
 */
const EMPTY_ARM64_ARTIFACT = '3dd0294a67f4101afe2951a43dfddc8548f6efa929fafa6318ba794110d13fce';

const writeImageFixture = (home: string): string => {
  const directory = 'template-Ab1234';
  const images = join(home, 'images');
  const template = join(images, directory);
  const pack = join(template, 'base.smolmachine');
  const content = 'test image';
  const digest = createHash('sha256').update(content).digest('hex');
  mkdirSync(template, { recursive: true });
  writeFileSync(pack, content);
  writeFileSync(
    join(images, 'current.json'),
    JSON.stringify({
      version: 2,
      directory,
      digest,
      selection: '',
      guestArch: 'arm64',
      artifactDigest: EMPTY_ARM64_ARTIFACT,
    }),
  );
  return pack;
};
