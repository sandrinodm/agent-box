import type { MachineBinding, MachineMount } from '@agent-box/smolvm';

import { createSmolvm } from '@agent-box/smolvm';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('../../smolvm/src/linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

import type { NetworkPolicy } from './policy.ts';

import { isRecord, parseJson } from '../../smolvm/src/json.ts';
import { networkPolicy } from './policy.ts';
import { verifyNetwork } from './verify.ts';

const TRANSCRIPT_MOUNT: MachineMount = {
  host: '/home/fixture/transcripts',
  guest: '/abx/transcripts',
};
const OFFLINE_POLICY: NetworkPolicy = networkPolicy('off', []);
const RESTRICTED_POLICY: NetworkPolicy = networkPolicy('restricted', ['api.example.com']);
const RESTRICTED_BINDING: MachineBinding = {
  name: 'example',
  env: 'EXAMPLE_API_KEY',
  host: 'api.example.com',
};
const FIXTURE_DIR = new URL('./fixtures/linux-evidence/', import.meta.url);
const HOST_PATH_PATTERN = /\/Users\/|\/home\/dev\/|\/tmp\/|\/private\/tmp\//u;
const SECRET_PATTERN = /sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|synthetic-secret/u;

type Scenario = 'uid-mount' | 'plain-mount' | 'offline-builder' | 'restricted-binding';
type Artifact = 'status' | 'record' | 'launch';
type EvidencePatch = Partial<{
  readonly state: string;
  readonly mounts: unknown;
  readonly mount_owners: unknown;
  readonly shared_folders: unknown;
  readonly staged_mounts: unknown;
  readonly remote_volumes: unknown;
  readonly ports: unknown;
  readonly port_mappings: unknown;
  readonly auto_ports: unknown;
  readonly published_sockets: unknown;
  readonly mounted_sockets: unknown;
  readonly exposed_sockets: unknown;
  readonly mount_sockets: unknown;
  readonly ssh_agent: unknown;
  readonly docker_socket: unknown;
  readonly disks: unknown;
  readonly owner: unknown;
  readonly allowed_host_patterns: unknown;
  readonly allowed_hosts: unknown;
  readonly dns_filter_hosts: unknown;
  readonly network_backend: unknown;
  readonly egress_rules: unknown;
  readonly allowed_cidrs: unknown;
  readonly allow_private: unknown;
  readonly allow_udp: unknown;
  readonly allowed_udp: unknown;
  readonly use_host_proxy: unknown;
  readonly credentials: unknown;
}>;

const roots: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const readFixtureText = (scenario: Scenario, artifact: Artifact): string =>
  readFileSync(new URL(`${scenario}-${artifact}.json.fixture`, FIXTURE_DIR), 'utf8');

const patchFixture = (scenario: Scenario, artifact: Artifact, patch: EvidencePatch): string => {
  const parsed = parseJson(readFixtureText(scenario, artifact));
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in ${scenario}-${artifact}.json.fixture`);
  }

  return JSON.stringify({ ...parsed, ...patch });
};

const patchLaunchResources = (scenario: Scenario, patch: EvidencePatch): string => {
  const parsed = parseJson(readFixtureText(scenario, 'launch'));
  if (!isRecord(parsed) || !isRecord(parsed.resources)) {
    throw new Error(`Expected launch resources object in ${scenario}-launch.json.fixture`);
  }

  return JSON.stringify({ ...parsed, resources: { ...parsed.resources, ...patch } });
};

const readEgressRules = (scenario: Scenario, artifact: 'record' | 'launch'): Array<unknown> => {
  const parsed = parseJson(readFixtureText(scenario, artifact));
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in ${scenario}-${artifact}.json.fixture`);
  }

  const container = artifact === 'launch' ? parsed.resources : parsed;
  if (!isRecord(container) || !Array.isArray(container.egress_rules)) {
    throw new Error(`Expected egress_rules array in ${scenario}-${artifact}.json.fixture`);
  }

  return [...container.egress_rules];
};

function createEvidenceHarness(os: 'linux' | 'darwin', name: string) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-linux-evidence-'));
  roots.push(root);
  const linux = os === 'linux';
  const dbPath = join(
    root,
    linux ? '.local/share' : 'Library/Application Support',
    'smolvm/server/smolvm.db',
  );
  const vmDir = join(root, linux ? '.cache' : 'Library/Caches', 'smolvm/vms/one');
  mkdirSync(vmDir, { recursive: true });
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(join(vmDir, 'name'), name);

  const binary = join(root, 'smolvm');
  writeFileSync(
    binary,
    [
      '#!/bin/sh',
      'case "$1:$2" in',
      '  --version:) echo "smolvm 1.37.0";;',
      '  machine:status) cat "$4/status";;',
      `  machine:data-dir) echo "$4/${linux ? '.cache' : 'Library/Caches'}/smolvm/vms/one";;`,
      '  *) exit 1;;',
      'esac',
    ].join('\n'),
    { mode: 0o700 },
  );
  vi.stubEnv('ABX_SMOLVM', binary);
  vi.stubEnv('ABX_SMOLVM_STATE_DIR', root);

  const runSql = (input: string): void => {
    execFileSync('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', dbPath], { input });
  };
  runSql('CREATE TABLE vms(name TEXT PRIMARY KEY, data BLOB NOT NULL);');
  const target = linux
    ? ({ os: 'linux', arch: 'x64', guestArch: 'amd64' } as const)
    : ({ os: 'darwin', arch: 'arm64', guestArch: 'arm64' } as const);
  const backend = createSmolvm(target);
  return {
    writeRecord: (text: string): void => {
      runSql(
        `INSERT OR REPLACE INTO vms VALUES ('${name}', X'${Buffer.from(text).toString('hex')}');`,
      );
    },
    writeLaunch: (text: string): void => {
      writeFileSync(join(vmDir, 'agent.config.json'), text);
    },
    writeStatus: (text: string): void => {
      writeFileSync(join(root, 'status'), text);
    },
    removeLaunch: (): void => {
      rmSync(join(vmDir, 'agent.config.json'), { force: true });
    },
    verify: (expected: {
      readonly policy: NetworkPolicy;
      readonly bindings: ReadonlyArray<MachineBinding>;
      readonly mounts: ReadonlyArray<MachineMount>;
    }): void => {
      const observed = backend.status(name);
      if (!observed) {
        throw new Error('Missing fixture machine');
      }

      verifyNetwork(backend, observed, expected);
    },
  };
}

function loadScenario(os: 'linux' | 'darwin', scenario: Scenario, name: string) {
  const vm = createEvidenceHarness(os, name);
  vm.writeRecord(readFixtureText(scenario, 'record'));
  vm.writeLaunch(readFixtureText(scenario, 'launch'));
  vm.writeStatus(readFixtureText(scenario, 'status'));
  return vm;
}

describe('Linux evidence fixtures through the production verifier', () => {
  it('stores normalized Linux fixtures without real host paths or secrets', () => {
    const files = readdirSync(FIXTURE_DIR).filter((entry) => entry.endsWith('.json.fixture'));
    expect(files.length).toBe(12);
    for (const file of files) {
      const text = readFileSync(new URL(file, FIXTURE_DIR), 'utf8');
      expect(() => parseJson(text)).not.toThrow();
      expect(text).not.toMatch(HOST_PATH_PATTERN);
      expect(text).not.toMatch(SECRET_PATTERN);
    }
  });

  it('accepts the Linux uid-mount box while running and while stopped', () => {
    const vm = loadScenario('linux', 'uid-mount', 'm-uid');
    const expected = { policy: OFFLINE_POLICY, bindings: [], mounts: [TRANSCRIPT_MOUNT] };
    expect(() => vm.verify(expected)).not.toThrow();

    vm.writeStatus(patchFixture('uid-mount', 'status', { state: 'stopped' }));
    vm.removeLaunch();
    expect(() => vm.verify(expected)).not.toThrow();
  });

  it('refuses plain-mount Linux evidence in database or launch config, while Darwin accepts it', () => {
    const expected = { policy: OFFLINE_POLICY, bindings: [], mounts: [TRANSCRIPT_MOUNT] };

    const plainBoth = loadScenario('linux', 'plain-mount', 'm-plain');
    expect(() => plainBoth.verify(expected)).toThrow('Could not verify');

    const plainRecordOnly = loadScenario('linux', 'uid-mount', 'm-uid');
    plainRecordOnly.writeRecord(readFixtureText('plain-mount', 'record'));
    expect(() => plainRecordOnly.verify(expected)).toThrow('Could not verify');

    const plainLaunchOnly = loadScenario('linux', 'uid-mount', 'm-uid');
    plainLaunchOnly.writeLaunch(readFixtureText('plain-mount', 'launch'));
    expect(() => plainLaunchOnly.verify(expected)).toThrow('Could not verify');

    const darwinPlain = loadScenario('darwin', 'plain-mount', 'm-plain');
    expect(() => darwinPlain.verify(expected)).not.toThrow();
  });

  it('accepts the Linux offline builder with empty mounts and refuses injected mounts or owners', () => {
    const vm = loadScenario('linux', 'offline-builder', 'abx-builder');
    const expected = { policy: OFFLINE_POLICY, bindings: [], mounts: [] };
    expect(() => vm.verify(expected)).not.toThrow();

    vm.writeStatus(patchFixture('offline-builder', 'status', { state: 'stopped' }));
    vm.removeLaunch();
    expect(() => vm.verify(expected)).not.toThrow();

    vm.writeStatus(readFixtureText('offline-builder', 'status'));
    vm.writeLaunch(readFixtureText('offline-builder', 'launch'));
    vm.writeRecord(patchFixture('offline-builder', 'record', { mount_owners: [[0, 1000, 1000]] }));
    expect(() => vm.verify(expected)).toThrow('Could not verify');

    vm.writeRecord(readFixtureText('offline-builder', 'record'));
    vm.writeLaunch(readFixtureText('uid-mount', 'launch'));
    expect(() => vm.verify(expected)).toThrow('host mounts');
  });

  it('accepts a restricted Linux box with one credential binding and uid-mapped transcript share', () => {
    const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };
    expect(() => vm.verify(expected)).not.toThrow();

    vm.writeStatus(patchFixture('restricted-binding', 'status', { state: 'stopped' }));
    vm.removeLaunch();
    expect(() => vm.verify(expected)).not.toThrow();
  });

  it('refuses an extra share, staged mount, or remote volume in status, record, or launch config', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };

    const vmStatus = loadScenario('linux', 'restricted-binding', 'abx-restricted');
    vmStatus.writeStatus(
      patchFixture('restricted-binding', 'status', {
        mounts: 2,
        shared_folders: [
          { host: TRANSCRIPT_MOUNT.host, guest: TRANSCRIPT_MOUNT.guest, mode: 'rw' },
          { host: '/etc', guest: '/mnt/etc', mode: 'rw' },
        ],
      }),
    );
    expect(() => vmStatus.verify(expected)).toThrow('host mounts');

    for (const attachment of [
      { staged_mounts: [{ host_path: '/home/fixture/extra', guest_path: '/extra' }] },
      { remote_volumes: ['vol-1'] },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeStatus(patchFixture('restricted-binding', 'status', attachment));
      expect(() => vm.verify(expected)).toThrow('published ports');
    }

    for (const recordPatch of [
      {
        mounts: [
          [TRANSCRIPT_MOUNT.host, TRANSCRIPT_MOUNT.guest, false],
          ['/etc', '/mnt/etc', false],
        ],
      },
      { staged_mounts: [{ host_path: '/etc', guest_path: '/mnt/etc' }] },
      { remote_volumes: ['vol-1'] },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeRecord(patchFixture('restricted-binding', 'record', recordPatch));
      expect(() => vm.verify(expected)).toThrow(/Could not verify|published ports/u);
    }

    const mappedMount = {
      source: TRANSCRIPT_MOUNT.host,
      target: TRANSCRIPT_MOUNT.guest,
      read_only: false,
      staged: false,
      recorded_ownership: true,
      owner: [1000, 1000],
    };
    for (const launchPatch of [
      { mounts: [mappedMount, { ...mappedMount, target: '/mnt/extra' }] },
      { staged_mounts: [{ host_path: '/etc', guest_path: '/mnt/etc' }] },
      { remote_volumes: ['vol-1'] },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeLaunch(patchFixture('restricted-binding', 'launch', launchPatch));
      expect(() => vm.verify(expected)).toThrow(/Could not verify|published ports/u);
    }
  });

  it('refuses published or automatic ports in status, record, or launch config', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };

    for (const statusPatch of [
      { ports: 1 },
      { ports: -1 },
      { ports: 1.5 },
      { port_mappings: ['8080:80'] },
      { auto_ports: [8080] },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeStatus(patchFixture('restricted-binding', 'status', statusPatch));
      expect(() => vm.verify(expected)).toThrow(/published ports|invalid machine metadata/u);
    }

    for (const recordPatch of [{ ports: [[8080, 80]] }, { auto_ports: [8080] }]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeRecord(patchFixture('restricted-binding', 'record', recordPatch));
      expect(() => vm.verify(expected)).toThrow('published ports');
    }

    for (const launchPatch of [{ ports: [{ host: 8080, guest: 80 }] }, { auto_ports: [8080] }]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeLaunch(patchFixture('restricted-binding', 'launch', launchPatch));
      expect(() => vm.verify(expected)).toThrow('published ports');
    }
  });

  it('refuses host sockets, agent forwarding, and misplaced ownership fields across all evidence layers', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };
    const attachments: ReadonlyArray<EvidencePatch> = [
      { published_sockets: ['/run/host.sock:/run/guest.sock'] },
      { mounted_sockets: ['/run/host.sock'] },
      { exposed_sockets: ['/run/host.sock'] },
      { mount_sockets: ['/run/host.sock'] },
      { ssh_agent: true },
      { docker_socket: true },
      { disks: ['/home/fixture/extra.img'] },
    ];
    for (const patch of attachments) {
      const vmStatus = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vmStatus.writeStatus(patchFixture('restricted-binding', 'status', patch));
      expect(() => vmStatus.verify(expected)).toThrow('published ports');

      const vmRecord = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vmRecord.writeRecord(patchFixture('restricted-binding', 'record', patch));
      expect(() => vmRecord.verify(expected)).toThrow('published ports');

      const vmLaunch = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vmLaunch.writeLaunch(patchFixture('restricted-binding', 'launch', patch));
      expect(() => vmLaunch.verify(expected)).toThrow('published ports');
    }

    const vmMisplaced = loadScenario('linux', 'restricted-binding', 'abx-restricted');
    vmMisplaced.writeLaunch(patchLaunchResources('restricted-binding', { owner: [1000, 1000] }));
    expect(() => vmMisplaced.verify(expected)).toThrow('Could not verify');
  });

  it('refuses extra egress grants in status, database record, and launch resources', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };

    for (const statusPatch of [
      { allowed_host_patterns: ['=api.example.com', '=evil.example.com'] },
      { allowed_host_patterns: ['*.example.com'] },
      { allowed_hosts: ['evil.example.com'] },
      { allowed_cidrs: ['192.0.2.0/24'] },
      { allow_private: true },
      { allow_udp: true },
      { use_host_proxy: true },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeStatus(patchFixture('restricted-binding', 'status', statusPatch));
      expect(() => vm.verify(expected)).toThrow('network policy');
    }

    const rules = readEgressRules('restricted-binding', 'record');
    for (const recordPatch of [
      { dns_filter_hosts: ['=api.example.com', '=evil.example.com'] },
      { network_backend: 'tsi' },
      { egress_rules: rules.slice(1) },
      { egress_rules: [...rules, { cidr: '192.0.2.0/24', action: 'allow' }] },
      { allowed_cidrs: ['192.0.2.0/24'] },
      { allow_private: true },
      { allow_udp: true },
      { use_host_proxy: true },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeRecord(patchFixture('restricted-binding', 'record', recordPatch));
      expect(() => vm.verify(expected)).toThrow('network policy');
    }

    const launchRules = readEgressRules('restricted-binding', 'launch');
    for (const resourcePatch of [
      { network_backend: 'tsi' },
      { egress_rules: launchRules.slice(1) },
      { egress_rules: [...launchRules, { cidr: '192.0.2.0/24', action: 'allow' }] },
      { allowed_cidrs: ['192.0.2.0/24'] },
      { allow_private: true },
      { allow_udp: true },
      { allowed_udp: ['1.1.1.1:53'] },
      { use_host_proxy: true },
      { allowed_cidrs: ['10.1.2.3/32'] },
      { allowed_cidrs: ['93.184.215.14/32', '169.254.169.254/32'] },
      { allowed_cidrs: ['::ffff:10.1.2.3/128'] },
      { allowed_cidrs: ['fd00::1/128'] },
      { allowed_cidrs: ['0.0.0.0/0'] },
      { allowed_cidrs: ['2606:2800:21f:cb07::/64'] },
      { allowed_cidrs: ['not-an-address/32'] },
      { allowed_cidrs: 'api.example.com' },
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeLaunch(patchLaunchResources('restricted-binding', resourcePatch));
      expect(() => vm.verify(expected)).toThrow('network policy');
    }
  });

  it('accepts the resolved allowed-host routes smolvm records for a running machine', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };
    // smolvm 1.37.0 writes one /32 or /128 per resolved allowed-host address.
    const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
    vm.writeLaunch(
      patchLaunchResources('restricted-binding', {
        allowed_cidrs: ['93.184.215.14/32', '2606:2800:21f:cb07:6820:80da:af6b:8b2c/128'],
      }),
    );
    expect(() => vm.verify(expected)).not.toThrow();
  });

  it('refuses extra, altered, or over-privileged credential bindings', () => {
    const expected = {
      policy: RESTRICTED_POLICY,
      bindings: [RESTRICTED_BINDING],
      mounts: [TRANSCRIPT_MOUNT],
    };
    const binding = { name: 'example', env_var: 'EXAMPLE_API_KEY', hosts: ['api.example.com'] };
    for (const credentials of [
      [],
      [binding, { name: 'extra', env_var: 'EXTRA_KEY', hosts: ['api.example.com'] }],
      [{ ...binding, name: 'other' }],
      [{ ...binding, env_var: 'OTHER_KEY' }],
      [{ ...binding, hosts: ['other.example.com'] }],
      [{ ...binding, hosts: ['api.example.com', 'evil.example.com'] }],
      [{ ...binding, set_header: 'x-api-key' }],
      [{ ...binding, body: true }],
      [{ ...binding, body: 'json' }],
    ]) {
      const vm = loadScenario('linux', 'restricted-binding', 'abx-restricted');
      vm.writeStatus(patchFixture('restricted-binding', 'status', { credentials }));
      expect(() => vm.verify(expected)).toThrow(/Credential bindings|unexpected authority/u);
    }

    const vmOffline = loadScenario('linux', 'uid-mount', 'm-uid');
    vmOffline.writeStatus(patchFixture('uid-mount', 'status', { credentials: [binding] }));
    expect(() =>
      vmOffline.verify({ policy: OFFLINE_POLICY, bindings: [], mounts: [TRANSCRIPT_MOUNT] }),
    ).toThrow('Credential bindings');
  });
});
