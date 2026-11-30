import type * as Platform from '@agent-box/host-platform';
import type * as Fs from 'node:fs';

import { detectHostTarget } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { openBackend, probeBackend, SUPPORTED_VERSION } from './backend.ts';

const fs = await vi.importActual<typeof Fs>('node:fs');
const home = '/home/fixture';
const local = home + '/.smolvm';
const launcher = home + '/.local/bin/smolvm';
const system = '/opt/smolvm';
const target = detectHostTarget('linux', 'arm64');
const wrapper = fs.readFileSync(
  new URL('./fixtures/smolvm-1.37.7-wrapper.fixture', import.meta.url),
);
let root: string;
let foreign: string;

vi.mock('node:child_process', { spy: true });
vi.mock('@agent-box/host-platform', async (original) => ({
  ...(await original<typeof Platform>()),
  currentAccount: () => ({ homedir: '/home/fixture', uid: 1500 }),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof Fs>();
  return {
    ...actual,
    lstatSync: (path: string, options?: { throwIfNoEntry: false }) => {
      const info = actual.lstatSync(join(root, path), options);
      return info && Object.assign(info, { uid: path === foreign ? 888 : 0, gid: 80 });
    },
    // Only the designated symlink has a foreign owner. Opened files and directories belong to root.
    fstatSync: (descriptor: number) =>
      Object.assign(actual.fstatSync(descriptor), { uid: 0, gid: 80 }),
    statSync: (path: string) => actual.statSync(join(root, path)),
    accessSync: (path: string, mode: number) => actual.accessSync(join(root, path), mode),
    realpathSync: (path: string) => '/' + relative(root, actual.realpathSync(join(root, path))),
    readlinkSync: (path: string) => actual.readlinkSync(join(root, path)),
    readdirSync: (path: string) => actual.readdirSync(join(root, path)),
    readFileSync: (path: string) => actual.readFileSync(join(root, path)),
    openSync: (path: string, flags: string) => actual.openSync(join(root, path), flags),
  };
});

function file(path: string, bytes: Buffer | string): void {
  fs.mkdirSync(join(root, dirname(path)), { recursive: true, mode: 0o755 });
  fs.writeFileSync(join(root, path), bytes, { mode: 0o755 });
}

function release(install: string, machine = 183): void {
  const elf = Buffer.alloc(120);
  Buffer.from('7f454c46020101', 'hex').copy(elf);
  elf.writeUInt16LE(machine, 18);
  elf.writeUInt32LE(64, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  file(install + '/smolvm', wrapper);
  file(install + '/smolvm-bin', elf);
  file(install + '/agent-rootfs/usr/local/bin/smolvm-agent', elf);
  fs.symlinkSync('/bin/busybox', join(root, install, 'agent-rootfs/guest-link'));
  for (const name of ['libkrun.so', 'libepoxy.so', 'libkrunfw.so', 'libvirglrenderer.so']) {
    file(install + '/lib/' + name + '.1', elf);
    fs.symlinkSync(name + '.1', join(root, install, 'lib', name));
  }

  fs.mkdirSync(join(root, install, 'agent-rootfs/sbin'), { mode: 0o755 });
  fs.symlinkSync('/usr/local/bin/smolvm-agent', join(root, install, 'agent-rootfs/sbin/init'));
  fs.symlinkSync('libkrun.so', join(root, install, 'lib/libkrun.so.2'));
  fs.symlinkSync('libkrunfw.so', join(root, install, 'lib/libkrunfw.so.5'));

  for (const name of ['env', 'bash', 'readlink']) {
    file('/usr/bin/' + name, elf);
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'abx-engine-trust-')));
  foreign = '';
  vi.stubEnv('ABX_SMOLVM', undefined);
  vi.stubEnv('ABX_SMOLVM_STATE_DIR', undefined);
  vi.spyOn(process, 'geteuid').mockReturnValue(1500);
  fs.mkdirSync(join(root, dirname(launcher)), { recursive: true, mode: 0o755 });
  fs.symlinkSync(relative(dirname(launcher), local + '/smolvm'), join(root, launcher));
  fs.mkdirSync(join(root, 'usr/sbin'), { recursive: true, mode: 0o755 });
  fs.symlinkSync('usr/bin', join(root, 'bin'));
  fs.symlinkSync('usr/sbin', join(root, 'sbin'));
  release(local);
  vi.mocked(spawnSync).mockReturnValue({
    pid: 1,
    output: [],
    stdout: SUPPORTED_VERSION,
    stderr: '',
    status: 0,
    signal: null,
  });
});

afterEach(() => {
  vi.mocked(spawnSync).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(['default', 'override'])('Linux %s smolvm installation', (selection) => {
  it.each([
    home + '/.local',
    local,
    local + '/smolvm',
    local + '/smolvm-bin',
    '/usr/bin/env',
    '/usr/bin/bash',
    '/usr/bin/readlink',
    local + '/lib',
    local + '/lib/libkrun.so.1',
    local + '/agent-rootfs',
    local + '/agent-rootfs/usr/local/bin/smolvm-agent',
  ])('refuses a writable %s before launching a subprocess', (path) => {
    if (selection === 'override') {
      vi.stubEnv('ABX_SMOLVM', launcher);
    }

    const probe = probeBackend(target);
    expect(probe.supported).toBe(true);
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(join(root, path), 0o775);
    expect(probeBackend(target).error).toContain(path);
    expect(() => openBackend(target)).toThrow(path);
    expect(() => openBackend(target, probe)).toThrow(path);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});

describe('Linux engine policy', () => {
  it('probes the default launcher through Ubuntu env and identifies unsafe uutils permissions', () => {
    const cargo = join(root, 'usr/lib/cargo');
    const tools = join(cargo, 'bin/coreutils');
    const env = join(root, 'usr/bin/env');
    fs.mkdirSync(tools, { recursive: true });
    fs.renameSync(env, join(tools, 'env'));
    fs.symlinkSync('../lib/cargo/bin/coreutils/env', env);
    expect(probeBackend(target)).toMatchObject({ binary: launcher, supported: true });
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(cargo, 0o775);
    expect(probeBackend(target)).toMatchObject({
      binary: launcher,
      supported: false,
      unsafe: true,
      error: expect.stringContaining('/usr/lib/cargo (writable by group or others)'),
    });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each(['arm64', 'x64'])('accepts the complete system installation on %s', (arch) => {
    release(system, arch === 'arm64' ? 183 : 62);
    fs.unlinkSync(join(root, launcher));
    expect(openBackend(detectHostTarget('linux', arch)).binary).toBe(system + '/smolvm');
  });

  it.each([0, undefined])('refuses effective uid %s', (euid) => {
    vi.stubGlobal('process', Object.assign(Object.create(process), { geteuid: () => euid }));
    try {
      expect(probeBackend(target).supported).toBe(false);
      expect(() => openBackend(target)).toThrow('unprivileged');
      expect(spawnSync).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    'wrapper',
    'outside library',
    'foreign symlink',
    'missing agent',
    'missing soname',
    'wrong guest init',
    'foreign override',
    'non-native sibling',
  ])('rejects a %s before probing', (change) => {
    switch (change) {
      case 'wrapper':
        file(local + '/smolvm', Buffer.alloc(wrapper.length));
        break;
      case 'outside library':
        fs.symlinkSync('/usr/bin/bash', join(root, local, 'lib/extra'));
        break;
      case 'foreign symlink':
        foreign = launcher;
        break;
      case 'missing soname':
        fs.unlinkSync(join(root, local, 'lib/libkrun.so.2'));
        break;
      case 'wrong guest init': {
        const init = join(root, local, 'agent-rootfs/sbin/init');
        fs.unlinkSync(init);
        fs.symlinkSync('/usr/bin/other', init);
        break;
      }
      case 'missing agent':
        fs.unlinkSync(join(root, local, 'agent-rootfs/usr/local/bin/smolvm-agent'));
        break;
      case 'foreign override':
        file(home + '/.pi/smolvm', wrapper);
        vi.stubEnv('ABX_SMOLVM', home + '/.pi/smolvm');
        break;
      default:
        file(local + '/smolvm-bin', '#!/bin/bash');
    }

    expect(probeBackend(target).supported).toBe(false);
    expect(() => openBackend(target)).toThrow(/Unsafe|ENOENT/u);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
