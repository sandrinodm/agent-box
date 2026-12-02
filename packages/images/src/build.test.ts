import type { BufferedExecOptions, CommandResult } from '@agent-box/smolvm';
import type { FakeSmolvm, FakeStatus } from '@agent-box/smolvm/testing';

import { decodeJson } from '@agent-box/agent-api';
import { cursor } from '@agent-box/agent-cursor';
import { opencode } from '@agent-box/agent-opencode';
import { pi } from '@agent-box/agent-pi';
import { GUEST_CLI_PATH, GUEST_SESSION_PATH } from '@agent-box/guest';
import { detectHostTarget } from '@agent-box/host-platform';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { ImageBuildEvent, WithBuildLock } from './build.ts';

import { CLEAN_BASE } from './base.ts';
import { buildImage } from './build.ts';
import { readImage, readImageStatus } from './store.ts';

const target = detectHostTarget('darwin', 'arm64');
const OWNERSHIP = 'agent-box.image-build';
const withBuildLock: WithBuildLock = (action) => action();
const onProgress = (event: ImageBuildEvent): void => {
  if (event.kind === 'cleanup-failed') {
    throw new Error('Unexpected cleanup failure for ' + event.machine);
  }
};

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-image-test-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('buildImage', () => {
  it('resets build networking before packing and verifies an independent clone', () => {
    const fixture = fakeSmolvm();
    const agents = [opencode];
    const pack = buildImage(fixture.backend, {
      target,
      home: directory,
      refresh: false,
      agents,
      withBuildLock,
      onProgress,
    });
    expect(readImage(directory, agents, target)).toBe(pack);
    expect(fixture.actions).toEqual([
      'create:restricted',
      'verify:created',
      'verify:running',
      'first-exec',
      'verify:stopped',
      'reset-allow-list',
      'verify:stopped',
      'no-net',
      'verify:stopped',
      'verify:running',
      'first-exec',
      'verify:stopped',
      'pack',
      'create:offline',
      'verify:created',
      'verify:running',
      'first-exec',
      'write-marker',
      'verify:stopped',
      'create:offline',
      'verify:created',
      'verify:running',
      'first-exec',
      'verify:stopped',
    ]);
    expect(fixture.copied).toEqual([GUEST_CLI_PATH, GUEST_SESSION_PATH]);
    expect(fixture.tarballHosts).toEqual(['=deb.debian.org', '=opencode.ai']);
    expect(fixture.machineCount()).toBe(0);
  });

  it.each(['start', 'reset-allow-list', 'no-net', 'offline restart'] as const)(
    'aborts and removes the builder on mismatched evidence at %s',
    (phase) => {
      const fixture = fakeSmolvm();
      const readEvidence = fixture.backend.networkEvidence;
      fixture.backend.networkEvidence = (status) => {
        const evidence = readEvidence(status);
        if (
          status.state === 'running' &&
          phase === (status.network ? 'start' : 'offline restart')
        ) {
          return { ...evidence, running: undefined };
        }

        const reset = phase === 'reset-allow-list' && status.network && status.hosts.length === 0;
        const offline = phase === 'no-net' && !status.network;
        if (status.state === 'stopped' && (reset || offline)) {
          return { ...evidence, configured: { ...evidence.configured, hostAttachments: true } };
        }

        return evidence;
      };
      expect(() =>
        buildImage(fixture.backend, {
          target,
          home: directory,
          agents: [opencode],
          refresh: true,
          withBuildLock,
          onProgress,
        }),
      ).toThrow(expect.objectContaining({ code: 'policy-mismatch' }));
      expect(fixture.commands.length === 0).toBe(phase === 'start');
      expect(fixture.actions.includes('no-net')).toBe(
        phase === 'no-net' || phase === 'offline restart',
      );
      expect(fixture.commands.some(({ args }) => args.includes(CLEAN_BASE))).toBe(false);
      expect(fixture.actions).not.toContain('pack');
      expect(fixture.machineCount()).toBe(0);
    },
  );

  it('rejects a stale stopped status after start before it can authorize a guest command', () => {
    const fixture = fakeSmolvm();
    const status = fixture.backend.status;
    fixture.backend.status = (name) => {
      const machine = status(name);
      return machine?.state === 'running' ? { ...machine, state: 'stopped' } : machine;
    };
    expect(() =>
      buildImage(fixture.backend, {
        target,
        home: directory,
        agents: [opencode],
        refresh: true,
        withBuildLock,
        onProgress,
      }),
    ).toThrow(expect.objectContaining({ code: 'policy-mismatch' }));
    expect(fixture.commands).toHaveLength(0);
    expect(fixture.machineCount()).toBe(0);
  });

  it('preserves the previous template when the verification clone fails', () => {
    const fixture = fakeSmolvm();
    const agents = [opencode];
    const previous = buildImage(fixture.backend, {
      target,
      home: directory,
      refresh: false,
      agents,
      withBuildLock,
      onProgress,
    });

    const broken = fakeSmolvm({ breakVerification: true });
    expect(() =>
      buildImage(broken.backend, {
        target,
        home: directory,
        refresh: true,
        agents,
        withBuildLock,
        onProgress,
      }),
    ).toThrow('verify restored guest identity, disk and network');
    expect(readImage(directory, agents, target)).toBe(previous);
    expect(existsSync(previous)).toBe(true);
    expect(broken.machineCount()).toBe(0);
  });

  it('rejects an unavailable native base before accessing the cache or backend', () => {
    const fixture = fakeSmolvm();
    expect(() =>
      buildImage(fixture.backend, {
        target: detectHostTarget('linux', 'riscv64'),
        home: directory,
        refresh: false,
        agents: [opencode],
        withBuildLock,
        onProgress,
      }),
    ).toThrow('No reviewed Linux base image for other');
    expect(readdirSync(directory)).toEqual([]);
    expect(fixture.actions).toEqual([]);
  });

  it('checks the current architecture and installer pins before cloning or reusing', () => {
    const fixture = fakeSmolvm();
    const build = {
      target,
      home: directory,
      agents: [opencode],
      refresh: false,
      withBuildLock,
      onProgress,
    };
    const pack = buildImage(fixture.backend, build);
    const { arm64 } = opencode.install;
    if (arm64.kind !== 'tarball') {
      throw new Error('Expected the pinned OpenCode archive.');
    }

    const changed = {
      ...opencode,
      install: { ...opencode.install, arm64: { ...arm64, member: 'different' } },
    };
    fixture.actions.length = 0;
    expect(() => readImage(directory, [changed], target)).toThrow('pinned guest artifacts');
    expect(() => buildImage(fixture.backend, { ...build, agents: [changed] })).toThrow(
      'pinned guest artifacts',
    );
    expect(() => readImage(directory, [opencode], detectHostTarget('linux', 'x64'))).toThrow(
      'architecture does not match',
    );
    expect(readImageStatus(directory)).toMatchObject({
      version: 2,
      guestArch: 'arm64',
      artifactDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(readImage(directory, [opencode], target)).toBe(pack);
    expect(fixture.actions).toEqual([]);
  });

  it.each(['verify-clone', 'publish'] as const)(
    'rejects a staged pack replaced before %s',
    (at) => {
      const fixture = fakeSmolvm();
      const build = {
        target,
        home: directory,
        agents: [opencode],
        refresh: true,
        withBuildLock,
        onProgress,
      };
      const previous = buildImage(fixture.backend, build);
      const images = join(directory, 'images');
      const current = join(images, 'current.json');
      const original = readFileSync(current);
      const fresh = fakeSmolvm();
      expect(() =>
        buildImage(fresh.backend, {
          ...build,
          onProgress: (event) => {
            if (event.kind === at) {
              const candidate = readdirSync(images).find(
                (name) => name.startsWith('template-') && !previous.includes(name),
              );
              if (!candidate) {
                throw new Error('Missing staged pack.');
              }

              writeFileSync(join(images, candidate, 'base.smolmachine'), 'changed sidecar');
            }
          },
        }),
      ).toThrow('template digest changed');
      expect(readFileSync(current)).toEqual(original);
      expect(readImage(directory, [opencode], target)).toBe(previous);
      expect(fresh.actions.filter((action) => action === 'create:offline')).toHaveLength(
        at === 'publish' ? 2 : 0,
      );
      expect(fresh.machineCount()).toBe(0);
    },
  );

  it('reports each build machine it could not remove instead of printing', () => {
    const fixture = fakeSmolvm();
    const agents = [opencode];
    const events: Array<ImageBuildEvent> = [];
    fixture.backend.delete = () => {
      throw new Error('backend unavailable');
    };
    const pack = buildImage(fixture.backend, {
      target,
      home: directory,
      refresh: false,
      agents,
      withBuildLock,
      onProgress: (event) => {
        events.push(event);
      },
    });
    expect(readImage(directory, agents, target)).toBe(pack);
    const machines = events.flatMap((event) =>
      event.kind === 'cleanup-failed'
        ? [event.machine.replace(/^template-[A-Za-z0-9]{6}/u, '')]
        : [],
    );
    expect(machines).toEqual(['-isolation', '-verify', '-builder']);
  });

  it('reports each step in order, then only the reuse of an intact matching image', () => {
    const fixture = fakeSmolvm();
    const agents = [opencode];
    const events: Array<ImageBuildEvent> = [];
    const build = {
      target,
      home: directory,
      agents,
      withBuildLock,
      onProgress: events.push.bind(events),
    };
    buildImage(fixture.backend, { ...build, refresh: false });
    expect(events).toEqual([
      { kind: 'boot-builder' },
      { kind: 'prepare-base' },
      { kind: 'install-agent', agent: 'opencode', version: opencode.install.version },
      { kind: 'seal' },
      { kind: 'pack' },
      { kind: 'verify-clone', isolation: false },
      { kind: 'verify-clone', isolation: true },
      { kind: 'publish' },
      { kind: 'cleanup', afterFailure: false },
    ]);

    events.length = 0;
    buildImage(fixture.backend, { ...build, refresh: false });
    expect(events).toEqual([{ kind: 'reuse' }]);
  });

  it('installs the full Cursor bundle and verifies its launcher in both offline clones', () => {
    const fixture = fakeSmolvm();
    const agents = [cursor];
    buildImage(fixture.backend, {
      target,
      home: directory,
      refresh: false,
      agents,
      withBuildLock,
      onProgress,
    });

    const launcher = '/usr/local/bin/cursor';
    const install = fixture.commands.find(({ args }) => args.includes('install-agent'));
    expect(install?.options?.user).toBe('0:0');
    expect(install?.options?.host).toEqual({
      timeoutMs: 600_000,
      action: 'install the pinned cursor package',
    });
    expect(install?.args.slice(0, -1)).toEqual([
      'timeout',
      '--kill-after=5s',
      '300s',
      'node',
      GUEST_CLI_PATH,
      'install-agent',
    ]);
    expect(decodeJson(install?.args.at(-1) ?? '')).toEqual({
      kind: 'directory-tarball',
      url: 'https://downloads.cursor.com/lab/2026.12.02-5c6ebdc/linux/arm64/agent-cli-package.tar.gz',
      hash: 'sha256',
      digest: '5b1ec6f3b3653ff71e69e4ad835bbee44dac839ec229e6160c97687bbb38e2ff',
      root: 'dist-package',
      launcher: 'cursor-agent',
      target: '/opt/agent-box/cursor-2026.12.02-5c6ebdc',
      executable: launcher,
      guestArch: 'arm64',
      requiredFiles: ['node', 'index.js', 'package.json'],
    });
    expect(fixture.tarballHosts).toEqual(['=deb.debian.org', '=downloads.cursor.com']);

    const verifications = fixture.commands.filter(({ args }) => args[0] === launcher);
    expect(verifications).toHaveLength(3);
    expect(verifications.map(({ network }) => network)).toEqual([true, false, false]);
    for (const { args, options } of verifications) {
      expect(args).toEqual([launcher, '--version']);
      expect(options?.user).toBeUndefined();
      expect(options?.env).toEqual({ HOME: '/home/agent' });
      expect(options?.host).toBeUndefined();
    }
  });

  it.each(['arm64', 'x64'] as const)('builds the locked Pi package on Linux %s', (arch) => {
    const fixture = fakeSmolvm();
    buildImage(fixture.backend, {
      target: detectHostTarget('linux', arch),
      home: directory,
      refresh: false,
      agents: [pi],
      withBuildLock,
      onProgress,
    });

    const install = fixture.commands.find(({ args }) => args.includes('install-agent'));
    expect(install?.args.slice(0, -1)).toEqual([
      'timeout',
      '--kill-after=5s',
      '540s',
      'node',
      GUEST_CLI_PATH,
      'install-agent',
    ]);
    expect(decodeJson(install?.args.at(-1) ?? '')).toEqual({
      kind: 'npm-lock',
      profile: 'pi-1.7.0',
      target: '/opt/agent-box/pi-1.7.0',
      executable: '/usr/local/bin/pi',
    });
    expect(install?.options).toEqual({
      user: '0:0',
      host: { timeoutMs: 600_000, action: 'install the pinned pi package' },
    });
    expect(fixture.tarballHosts).toEqual(['=deb.debian.org', '=registry.npmjs.org']);
  });

  it('reports the guest watchdog deadline without partial installer output', () => {
    const fixture = fakeSmolvm({
      installResult: { code: 124, stdout: 'private stdout', stderr: 'private stderr' },
    });
    expect(() =>
      buildImage(fixture.backend, {
        target,
        home: directory,
        refresh: false,
        agents: [pi],
        withBuildLock,
        onProgress,
      }),
    ).toThrow(
      expect.objectContaining({
        message:
          'Could not install the pinned pi package. The guest installer timed out after 540 seconds.',
      }),
    );
  });

  it('reports a failed guest installer exit status when no output is available', () => {
    const fixture = fakeSmolvm({
      installResult: { code: 137, stdout: '', stderr: '' },
    });
    expect(() =>
      buildImage(fixture.backend, {
        target,
        home: directory,
        refresh: false,
        agents: [pi],
        withBuildLock,
        onProgress,
      }),
    ).toThrow(
      'Could not install the pinned pi package. The guest installer exited with status 137.',
    );
  });
});

const fakeSmolvm = (
  fixtureOptions: {
    readonly breakVerification?: boolean;
    readonly installResult?: CommandResult;
  } = {},
) => {
  const { breakVerification = false, installResult } = fixtureOptions;
  const machines = new Map<string, FakeStatus>();
  const firstExec = new Set<string>();
  const actions: Array<string> = [];
  const copied: Array<string> = [];
  const tarballHosts: Array<string> = [];
  const commands: Array<{
    args: ReadonlyArray<string>;
    options: BufferedExecOptions | undefined;
    network: boolean;
  }> = [];
  const backend: FakeSmolvm = {
    create: (name, spec) => {
      const building = 'image' in spec.source;
      const hosts = spec.network.mode === 'restricted' ? spec.network.hosts.map(exactHost) : [];
      expect(spec.size).toEqual({ cpus: 2, memoryMib: 1536 });
      expect(spec.labels).toEqual({ [OWNERSHIP]: name });
      if (building) {
        tarballHosts.push(...hosts);
      }

      actions.push(building ? 'create:restricted' : 'create:offline');
      machines.set(name, {
        name,
        state: 'created',
        reportedState: 'created',
        network: building,
        labels: { [OWNERSHIP]: name },
        hosts,
        mounts: 0,
        sharedFolders: [],
        ports: 0,
        credentials: [],
        additionalEgress: false,
        hostAttachments: false,
      });
    },
    pack: (name, output) => {
      const state = requireMachine(machines, name);
      expect(state.state).toBe('stopped');
      expect(state.hosts).toEqual([]);
      expect(state.network).toBe(false);
      actions.push('pack');
      writeFileSync(output, 'test executable');
      writeFileSync(output + '.smolmachine', 'test sidecar');
    },
    machine: (name) => ({
      start: () => {
        firstExec.add(name);
        requireMachine(machines, name).state = 'running';
      },
      stop: () => {
        requireMachine(machines, name).state = 'stopped';
      },
      exec: (args, options) => {
        const { network } = requireMachine(machines, name);
        if (firstExec.delete(name)) {
          actions.push('first-exec');
        }

        commands.push({ args, options, network });
        if (args[0] === 'touch') {
          actions.push('write-marker');
        }

        const verification = args.includes('verify-guest');
        if (
          installResult !== undefined &&
          (args.includes('install-agent') || args.includes('npm'))
        ) {
          return installResult;
        }

        const versions = new Map([
          ['/usr/local/bin/opencode', 'v2.4.3\n'],
          ['/usr/local/bin/cursor', '2026.12.02-5c6ebdc\n'],
          ['/usr/local/bin/pi', `${pi.install.version}\n`],
        ]);
        return {
          code: verification && breakVerification ? 1 : 0,
          stdout: versions.get(args[0] ?? '') ?? '',
          stderr: '',
        };
      },
      invocation: () => {
        throw new Error('unexpected interactive command');
      },
      copyFrom: () => {
        throw new Error('unexpected copy');
      },
      copyTo: (source, destination) => {
        expect(existsSync(source)).toBe(true);
        expect(commands.some(({ args }) => args.includes('install-agent'))).toBe(false);
        copied.push(destination);
      },
      refreshCredential: () => {
        throw new Error('unexpected credential refresh');
      },
      removeCredential: () => {
        throw new Error('unexpected credential removal');
      },
    }),
    list: () => Array.from(machines.values()),
    status: (name) => machines.get(name),
    networkEvidence: (status) => {
      const mode = status.network ? 'restricted' : 'off';
      const hosts = status.hosts.map((host) => host.slice(1));
      actions.push('verify:' + status.state);
      return expectedNetEvidence({ mode, hosts }, status);
    },
    setLabel: () => {
      throw new Error('unexpected label');
    },
    disableNetwork: (name, step) => {
      const state = requireMachine(machines, name);
      expect(state.state).toBe('stopped');
      if (step !== 'no-net') {
        actions.push('reset-allow-list');
        state.hosts = [];
      }

      if (step !== 'reset-allow-list') {
        actions.push('no-net');
        state.network = false;
      }
    },
    delete: (name) => {
      machines.delete(name);
    },
  };
  return { backend, actions, commands, copied, tarballHosts, machineCount: () => machines.size };
};

const exactHost = (host: string): string => '=' + host;

const requireMachine = (machines: Map<string, FakeStatus>, name: string): FakeStatus => {
  const machine = machines.get(name);
  if (machine === undefined) {
    throw new Error('Unknown fixture machine');
  }

  return machine;
};
