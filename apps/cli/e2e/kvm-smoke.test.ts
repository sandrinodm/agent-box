import type { Smolvm } from '@agent-box/smolvm';

import { decodeJson } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';
import { linuxMountType } from '@agent-box/host-platform';
import { buildImage } from '@agent-box/images';
import { createSmolvm } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import { openHome } from '../src/home.ts';
import { requireCommandTools } from '../src/platform/command-requirements.ts';
import { currentPlatform } from '../src/platform/requirements.ts';

// The unit test setup simulates ext4. Both the image build and compiled CLI need real mounts here.
vi.unmock('../../../packages/host-platform/src/linux-mount.ts');

const BIN = join(import.meta.dirname, '../../../build/abx');
const BOX = 'kvm-smoke';
const SEED = 'seed.txt';
const SEED_CONTENT = 'committed host content\n';
const MARKER = 'guest.txt';
const MARKER_CONTENT = 'persisted guest content\n';
const GUEST_UID = '1000';
const COMMAND_TIMEOUT_MS = 120_000;
const BOX_CREATE_TIMEOUT_MS = 300_000;
const IMAGE_TIMEOUT_MS = 900_000;
const BOX_LIFECYCLE_TIMEOUT_MS = 600_000;
const PRIVATE_MODE = 0o700;
const GUEST_KERNEL_ARCH = { arm64: 'aarch64', amd64: 'x86_64' } as const;

type CommandOptions = {
  input?: string;
  timeout?: number;
};

let root: string | undefined;
let backend: Smolvm | undefined;
let repository: string;
let env: NodeJS.ProcessEnv;
let guestArch: keyof typeof GUEST_KERNEL_ARCH;

describe('compiled abx on Linux KVM with a base guest image', () => {
  beforeAll(() => {
    const platform = currentPlatform();
    const { host } = platform;
    if (host.os !== 'linux' || host.guestArch === 'other' || host.support !== 'supported') {
      throw new Error('Run the KVM smoke suite on supported Linux as an unprivileged user.');
    }

    const parent = realpathSync(tmpdir());
    const mount = linuxMountType(parent);
    if (mount !== 'ext4') {
      throw new Error(`Set TMPDIR to a local ext4 directory. ${parent} uses ${mount}.`);
    }

    guestArch = host.guestArch;
    accessSync(BIN, constants.X_OK);
    root = mkdtempSync(join(parent, 'kvm-'));
    process.stdout.write(`KVM smoke guest=${guestArch} uid=${platform.euid} fixture=${root}\n`);

    configureFixture(root);
    requireCommandTools(platform, 'image build');
    backend = createSmolvm(host);
    const image = buildImage(backend, {
      home: openHome(),
      target: host,
      refresh: false,
      agents: [],
      // Each run owns a new image directory and has just one builder.
      withBuildLock: (action) => action(),
      onProgress: (event) => process.stdout.write(`KVM smoke image ${JSON.stringify(event)}\n`),
    });
    process.stdout.write(`KVM smoke image ready ${image}\n`);
    assertNoMachines(backend);
  }, IMAGE_TIMEOUT_MS);

  afterAll(() => {
    try {
      if (backend !== undefined) {
        removeRemainingMachines(backend);
      }

      if (root !== undefined) {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, COMMAND_TIMEOUT_MS);

  it(
    'boots, stops, resumes, and removes a seeded offline box',
    () => {
      expect(decodeJson(abx(['image', '--json']))).toMatchObject({
        present: true,
        agents: [],
        guestArch,
      });

      const uid = abx(['shell', BOX, '--net', 'off', '--', 'id', '-u'], {
        timeout: BOX_CREATE_TIMEOUT_MS,
      });
      expect(uid.trim()).toBe(GUEST_UID);
      expect(inBox(['uname', '-m']).trim()).toBe(GUEST_KERNEL_ARCH[guestArch]);
      expect(inBox(['cat', SEED])).toBe(SEED_CONTENT);
      expectOfflineBox();
      expect(inBox(['tee', MARKER], { input: MARKER_CONTENT })).toBe(MARKER_CONTENT);
      expect(existsSync(join(repository, MARKER))).toBe(false);

      expect(decodeJson(abx(['stop', BOX, '--json']))).toMatchObject({
        results: [{ name: BOX, result: 'stopped' }],
      });
      expect(inBox(['cat', MARKER])).toBe(MARKER_CONTENT);
      expectOfflineBox();

      abx(['stop', BOX]);
      expect(decodeJson(abx(['rm', BOX, '--json']))).toMatchObject({
        removed: [{ name: BOX, machine: 'deleted' }],
      });
      expect(decodeJson(abx(['ls', '--json']))).toMatchObject({ boxes: [] });
      expect(backend?.list()).toEqual([]);
    },
    BOX_LIFECYCLE_TIMEOUT_MS,
  );
});

function configureFixture(directory: string): void {
  repository = join(directory, 'repo');
  const tmp = join(directory, 'tmp');
  const home = join(directory, 'home');
  const state = join(directory, 'st');
  mkdirSync(repository, { mode: PRIVATE_MODE });
  mkdirSync(tmp, { mode: PRIVATE_MODE });
  vi.stubEnv('ABX_HOME', home);
  vi.stubEnv('ABX_SMOLVM_STATE_DIR', state);
  vi.stubEnv('TMPDIR', tmp);
  env = {
    HOME: directory,
    TMPDIR: tmp,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'C.UTF-8',
    ABX_HOME: home,
    ABX_SMOLVM: process.env.ABX_SMOLVM,
    ABX_SMOLVM_STATE_DIR: state,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  run('/usr/bin/git', ['init', '-q', '-b', 'main']);
  run('/usr/bin/git', ['config', '--local', 'user.name', 'KVM Smoke']);
  run('/usr/bin/git', ['config', '--local', 'user.email', 'smoke@example.invalid']);
  writeFileSync(join(repository, SEED), SEED_CONTENT);
  run('/usr/bin/git', ['add', SEED]);
  run('/usr/bin/git', ['commit', '-qm', 'seed']);
}

function expectOfflineBox(): void {
  expect(abx(['net', BOX])).toBe('off\n');
  inBox(
    guestCommand(
      'verify-egress',
      { blockedHost: 'example.com', blockedIpv4Url: 'http://1.1.1.1/' },
      { timeout: '20s' },
    ),
  );
}

function inBox(args: ReadonlyArray<string>, options?: CommandOptions): string {
  return abx(['shell', BOX, '--no-create', '--', ...args], options);
}

function abx(args: ReadonlyArray<string>, options?: CommandOptions): string {
  return run(BIN, args, options);
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  { input, timeout = COMMAND_TIMEOUT_MS }: CommandOptions = {},
): string {
  const result = spawnSync(command, args, {
    cwd: repository,
    env,
    encoding: 'utf8',
    input,
    timeout,
    killSignal: 'SIGKILL',
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${result.stderr}`, {
      cause: result.error,
    });
  }

  return result.stdout;
}

function removeRemainingMachines(engine: Smolvm): void {
  for (const { name } of engine.list()) {
    process.stdout.write(`KVM smoke removing leftover machine ${name}\n`);
    engine.delete(name);
  }

  assertNoMachines(engine);
}

function assertNoMachines(engine: Smolvm): void {
  const names = engine.list().map(({ name }) => name);
  if (names.length > 0) {
    throw new Error(`KVM smoke left machines in disposable state: ${names.join(', ')}`);
  }
}
