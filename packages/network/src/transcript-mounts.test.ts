import { createSmolvm } from '@agent-box/smolvm';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('../../smolvm/src/linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

import { verifyNetwork } from './verify.ts';

const MOUNT = { host: '/home/fixture/transcripts', guest: '/abx/transcripts' };
const SHARE = { ...MOUNT, mode: 'rw' };
const TRIPLE = [MOUNT.host, MOUNT.guest, false];
const OWNER = [0, 1000, 1000];
const PLAIN = { source: MOUNT.host, target: MOUNT.guest, read_only: false, staged: false };
const MAPPED = { ...PLAIN, recorded_ownership: true, owner: [1000, 1000] };
const POLICY = { mode: 'off', hosts: [] } as const;

const capture = (name: string): string =>
  readFileSync(
    new URL(`./fixtures/transcript-mounts/${name}.json.fixture`, import.meta.url),
    'utf8',
  );

const launch = (mounts: unknown, extra = {}): string =>
  JSON.stringify({ version: 1, resources: { network: false }, ports: [], mounts, ...extra });

const record = (mounts: unknown, owners?: unknown): string =>
  JSON.stringify({ network: false, mounts, mount_owners: owners });

const roots: Array<string> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function engine(os: 'linux' | 'darwin', name: string) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-transcript-evidence-'));
  roots.push(root);
  const linux = os === 'linux';
  const db = join(
    root,
    linux ? '.local/share' : 'Library/Application Support',
    'smolvm/server/smolvm.db',
  );
  const dir = join(root, linux ? '.cache' : 'Library/Caches', 'smolvm/vms/one');
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(join(dir, 'name'), name);
  const binary = join(root, 'smolvm');
  writeFileSync(
    binary,
    [
      '#!/bin/sh',
      'case "$1:$2" in',
      '  --version:) echo "smolvm 1.38.2";;',
      String.raw`  machine:create) printf "%s\n" "$@" > "$4/argv";;`,
      '  machine:status) cat "$4/status";;',
      `  machine:data-dir) echo "$4/${linux ? '.cache' : 'Library/Caches'}/smolvm/vms/one";;`,
      '  *) exit 1;;',
      'esac',
    ].join('\n'),
    { mode: 0o700 },
  );
  vi.stubEnv('ABX_SMOLVM', binary);
  vi.stubEnv('ABX_SMOLVM_STATE_DIR', root);
  const sql = (input: string): void => {
    execFileSync('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', db], { input });
  };
  sql('CREATE TABLE vms(name TEXT PRIMARY KEY, data BLOB NOT NULL);');
  const backend = createSmolvm({ os, arch: 'arm64', guestArch: 'arm64' });
  const status = {
    name,
    state: 'running',
    labels: {},
    credentials: [],
    ports: 0,
    network: false,
    mounts: 1,
    shared_folders: [SHARE],
  };
  writeFileSync(join(root, 'status'), JSON.stringify(status));
  return {
    create() {
      backend.create(name, {
        source: { image: 'node:24-bookworm' },
        labels: {},
        mounts: [MOUNT],
        network: POLICY,
      });
      return readFileSync(join(root, 'argv'), 'utf8').trimEnd().split('\n');
    },
    writeRecord(text: string) {
      sql(
        `INSERT OR REPLACE INTO vms VALUES ('${name}', X'${Buffer.from(text).toString('hex')}');`,
      );
    },
    writeLaunch(text: string) {
      writeFileSync(join(dir, 'agent.config.json'), text);
    },
    writeStatus(text: string) {
      writeFileSync(join(root, 'status'), text);
    },
    status,
    verify(mounts = [MOUNT]) {
      const observed = backend.status(name);
      if (!observed) {
        throw new Error('Missing fixture machine');
      }

      verifyNetwork(backend, observed, { policy: POLICY, bindings: [], mounts });
    },
  };
}

describe('transcript mount evidence', () => {
  it.each(['darwin', 'linux'] as const)('creates and verifies the share for injected %s', (os) => {
    const linux = os === 'linux';
    const vm = engine(os, linux ? 'm-uid' : 'm-plain');
    const argv = vm.create();
    const volume = linux
      ? '/home/fixture/transcripts:/abx/transcripts:uid=1000,gid=1000'
      : '/home/fixture/transcripts:/abx/transcripts';
    expect(argv.slice(argv.indexOf('--volume'))).toEqual(['--volume', volume]);
    vm.writeRecord(capture(linux ? 'mapped-record' : 'plain-record'));
    vm.writeLaunch(linux ? capture('mapped-launch') : launch([PLAIN]));
    vm.verify();
  });

  it('checks configured Linux ownership before start and requires live evidence while running', () => {
    const vm = engine('linux', 'm-uid');
    vm.writeStatus(JSON.stringify({ ...vm.status, state: 'stopped' }));
    vm.writeRecord(capture('mapped-record'));
    vm.verify();
    vm.writeRecord(capture('plain-record'));
    expect(() => vm.verify()).toThrow('Could not verify');
    vm.writeRecord(capture('mapped-record'));
    vm.writeStatus(JSON.stringify(vm.status));
    expect(() => vm.verify()).toThrow('Could not verify');
  });

  it('rejects missing, extra, reordered and malformed database mounts and indexed owners', () => {
    const vm = engine('linux', 'm-uid');
    vm.writeLaunch(capture('mapped-launch'));
    for (const owners of [
      undefined,
      null,
      false,
      {},
      [],
      OWNER,
      [null],
      [[0, 1000]],
      [[0, 1000, 1000, 1000]],
      [OWNER, OWNER],
      [OWNER, [0, 1, 2]],
      [[1, 1000, 1000]],
      [[1000, 0, 1000]],
      [[-1, 1000, 1000]],
      [[0.5, 1000, 1000]],
      [['0', 1000, 1000]],
      [[0, '1000', 1000]],
      [[0, 1000, -1]],
      [[0, 1001, 1000]],
      [[0, 1000, 1001]],
      [[0, 1000, 2 ** 53]],
      [['x'.repeat(65_536), 1000, 1000]],
    ]) {
      vm.writeRecord(record([TRIPLE], owners));
      expect(() => vm.verify()).toThrow('Could not verify');
    }

    for (const mounts of [
      undefined,
      null,
      {},
      [],
      [TRIPLE, TRIPLE],
      [[MOUNT.host, MOUNT.guest]],
      [[...TRIPLE, 0]],
      [[MOUNT.host, MOUNT.guest, true]],
      [[MOUNT.host, MOUNT.guest, 0]],
      [[0, MOUNT.guest, false]],
      [[MOUNT.guest, MOUNT.host, false]],
      [['/other', MOUNT.guest, false]],
      [[MOUNT.host, '/other', false]],
    ]) {
      vm.writeRecord(record(mounts, [OWNER]));
      expect(() => vm.verify()).toThrow(/Could not verify|host mounts/u);
    }

    vm.writeRecord(
      record([TRIPLE], [OWNER]).replace(
        '"mount_owners":',
        '"mount_owners":[[0,1000,1000]],"mount_owners":',
      ),
    );
    expect(() => vm.verify()).toThrow('Could not verify');
  });

  it('requires both Linux launch fields and the exact unstaged read-write path pair', () => {
    const vm = engine('linux', 'm-uid');
    vm.writeRecord(capture('mapped-record'));
    for (const mount of [
      PLAIN,
      { ...MAPPED, owner: undefined },
      { ...MAPPED, recorded_ownership: undefined },
      { ...MAPPED, recorded_ownership: false },
      { ...MAPPED, recorded_ownership: 1 },
      { ...MAPPED, owner: null },
      { ...MAPPED, owner: [1000] },
      { ...MAPPED, owner: OWNER },
      { ...MAPPED, owner: [1000, '1000'] },
      { ...MAPPED, owner: [1001, 1000] },
      { ...MAPPED, owner: [1000, 999] },
      { ...MAPPED, extra: false },
      { ...MAPPED, read_only: true },
      { ...MAPPED, read_only: undefined },
      { ...MAPPED, staged: 0 },
      { ...MAPPED, staged: undefined },
      { ...MAPPED, source: '/other' },
      { ...MAPPED, target: '/other' },
      { ...MAPPED, source: 'x'.repeat(65_536) },
    ]) {
      vm.writeLaunch(launch([mount]));
      expect(() => vm.verify()).toThrow(/Could not verify|host mounts/u);
    }

    for (const mounts of [null, undefined, {}, [], [MAPPED, MAPPED]]) {
      vm.writeLaunch(launch(mounts));
      expect(() => vm.verify()).toThrow(/Could not verify|host mounts/u);
    }

    vm.writeLaunch(launch([MAPPED]).replace('"owner":', '"owner":[0,0],"owner":'));
    expect(() => vm.verify()).toThrow('Could not verify');
  });

  it('refuses ownership fields on Darwin', () => {
    const vm = engine('darwin', 'm-plain');
    vm.writeLaunch(launch([PLAIN]));
    vm.writeRecord(capture('mapped-record'));
    expect(() => vm.verify()).toThrow('Could not verify');
    vm.writeRecord(capture('plain-record'));
    for (const mount of [
      MAPPED,
      { ...PLAIN, owner: null },
      { ...PLAIN, recorded_ownership: false },
    ]) {
      vm.writeLaunch(launch([mount]));
      expect(() => vm.verify()).toThrow('Could not verify');
    }
  });

  it.each(['darwin', 'linux'] as const)('accepts only plain status shares on %s', (os) => {
    const vm = engine(os, 'box');
    const linux = os === 'linux';
    vm.writeRecord(capture(linux ? 'mapped-record' : 'plain-record'));
    vm.writeLaunch(linux ? capture('mapped-launch') : launch([PLAIN]));
    for (const shared_folders of [
      undefined,
      null,
      {},
      [],
      [SHARE, SHARE],
      [{ ...SHARE, mode: 'ro' }],
      [{ ...SHARE, mode: undefined }],
      [{ ...SHARE, host: '/'.padEnd(4096, 'x') }],
      [{ ...SHARE, guest: SHARE.host, host: SHARE.guest }],
      [{ ...SHARE, owner: [1000, 1000] }],
      [{ ...SHARE, recorded_ownership: true }],
    ]) {
      vm.writeStatus(JSON.stringify({ ...vm.status, shared_folders }));
      expect(() => vm.verify()).toThrow(/invalid machine metadata|host mounts/u);
    }

    vm.writeStatus(JSON.stringify(vm.status).replace('"mode":', '"mode":"ro","mode":'));
    expect(() => vm.verify()).toThrow('ambiguous metadata');
  });

  it.each(['darwin', 'linux'] as const)(
    'refuses owners on a mount-free builder or probe on %s',
    (os) => {
      const vm = engine(os, 'builder');
      vm.writeStatus(JSON.stringify({ ...vm.status, mounts: 0, shared_folders: [] }));
      vm.writeLaunch(launch([]));
      for (const owners of [undefined, []]) {
        vm.writeRecord(record([], owners));
        vm.verify([]);
      }

      vm.writeRecord(record([], [OWNER]));
      expect(() => vm.verify([])).toThrow('Could not verify');
      vm.writeRecord(record([], []));
      vm.writeLaunch(launch([], { mount_owners: [OWNER] }));
      expect(() => vm.verify([])).toThrow('Could not verify');
    },
  );
});
