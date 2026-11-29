import type * as Platform from '@agent-box/host-platform';
import type * as Fs from 'node:fs';

import { detectHostTarget } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { HostLoginCommand } from './command.ts';

import { HOST_LOGIN_RUNTIME } from './command.ts';

const fs = await vi.importActual<typeof Fs>('node:fs');
const home = '/home/fixture';
const bin = home + '/.local/bin';
const piRoot = home + '/.pi';
const system = '/usr/local/bin';
const version = '1.6.1';
const target = detectHostTarget('linux', 'arm64');
const client: HostLoginCommand = {
  owner: 'pi',
  linuxPackage: { name: '@earendil-works/pi-coding-agent', entry: 'dist/bundle/cli.js' },
  version,
  versionOutput: version,
  target,
  trustedRoots: [piRoot],
  environment: { HOME: '/private/profile', PI_CODING_AGENT_DIR: '/private/profile' },
};
let root: string;
const lookups: Array<string> = [];

vi.mock('node:child_process', { spy: true });
vi.mock('@agent-box/host-platform', async (original) => ({
  ...(await original<typeof Platform>()),
  currentAccount: () => ({ homedir: '/home/fixture', uid: 1500, gid: 1500 }),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof Fs>();
  return {
    ...actual,
    lstatSync: (path: string) => {
      lookups.push(path);
      return Object.assign(actual.lstatSync(join(root, path)), { uid: 0, gid: 80 });
    },
    realpathSync: (path: string) => '/' + relative(root, actual.realpathSync(join(root, path))),
    readlinkSync: (path: string) => actual.readlinkSync(join(root, path)),
    accessSync: (path: string, mode: number) => actual.accessSync(join(root, path), mode),
    readdirSync: (path: string) => actual.readdirSync(join(root, path)),
    openSync: (path: string, flags: string) => actual.openSync(join(root, path), flags),
  };
});

// A static ELF64 header and one program header. The subprocess boundary is recorded.
function elf(loader?: string): Buffer {
  const file = Buffer.alloc(120 + (loader ? loader.length + 1 : 0));
  Buffer.from('7f454c46020101', 'hex').copy(file);
  file.writeUInt16LE(2, 16);
  file.writeUInt16LE(183, 18);
  file.writeUInt32LE(64, 32);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(1, 56);
  if (loader) {
    file.writeUInt32LE(3, 64);
    file.writeUInt32LE(120, 72);
    file.writeUInt32LE(loader.length + 1, 96);
    file.write(loader, 120);
  }

  return file;
}

function install(path: string, bytes: Buffer | string = elf()): void {
  fs.mkdirSync(join(root, dirname(path)), { recursive: true });
  fs.writeFileSync(join(root, path), bytes, { mode: 0o755 });
}

function link(launcher: string, destination: string): void {
  fs.mkdirSync(join(root, dirname(launcher)), { recursive: true });
  fs.symlinkSync(relative(dirname(launcher), destination), join(root, launcher));
}

function login(command = client): void {
  HOST_LOGIN_RUNTIME.login(command, ['auth', 'login', 'openai']);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'abx-linux-install-')));
  fs.mkdirSync(join(root, 'usr/bin'), { recursive: true });
  fs.symlinkSync('usr/bin', join(root, 'bin'));
  lookups.length = 0;
  vi.mocked(spawnSync).mockReturnValue({
    pid: 1,
    output: [],
    stdout: version,
    stderr: '',
    status: 0,
    signal: null,
  });
});

afterEach(() => {
  vi.mocked(spawnSync).mockReset();
  vi.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

describe('Linux native host-login execution', () => {
  it('searches fixed directories and passes only the private profile and Linux environment', () => {
    vi.stubEnv('PATH', '/tmp/shims');
    vi.stubEnv('HOME', '/tmp/ambient');
    vi.stubEnv('NODE_OPTIONS', '--require=/tmp/ambient');
    vi.stubEnv('LANG', 'POSIX');
    vi.stubEnv('LC_ALL', 'C');
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-only');
    install(piRoot + '/bin/pi');
    link(bin + '/pi', piRoot + '/bin/pi');
    fs.mkdirSync(join(root, system), { recursive: true });
    login();
    expect(lookups.filter((path) => path.endsWith('/pi') && !path.startsWith(piRoot))).toEqual([
      '/usr/bin/pi',
      '/usr/bin/pi',
      system + '/pi',
      bin + '/pi',
    ]);
    const options = expect.objectContaining({
      cwd: '/',
      env: {
        ...client.environment,
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        NODE_OPTIONS: '--no-global-search-paths',
        RUST_LOG: 'off',
      },
    });
    expect(vi.mocked(spawnSync).mock.calls).toEqual([
      [piRoot + '/bin/pi', ['--version'], options],
      [piRoot + '/bin/pi', ['auth', 'login', 'openai'], options],
    ]);
    vi.mocked(spawnSync).mockClear();
    expect(() => login({ ...client, trustedRoots: [] })).toThrow(/trusted system/u);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('rejects root:staff group writes to /usr/local/bin even for GID 80', () => {
    install(system + '/pi');
    login();
    expect(spawnSync).toHaveBeenCalledTimes(2);
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(join(root, system), 0o775);
    expect(() => login()).toThrow('Unsafe executable path: /usr/local/bin');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    '/opt/homebrew/bin',
    home + '/Library/pnpm/bin',
    home + '/.nvm/versions/node/v26/bin',
    home + '/.local/share/mise/installs/node/26/bin',
  ])('rejects a link to %s before probing', (prefix) => {
    install(piRoot + '/bin/pi');
    link(bin + '/pi', piRoot + '/bin/pi');
    login();
    vi.mocked(spawnSync).mockClear();
    install(prefix + '/pi');
    fs.unlinkSync(join(root, bin, 'pi'));
    link(bin + '/pi', prefix + '/pi');
    expect(() => login()).toThrow(/(?:Unsafe|trusted system)/u);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('stops after the version probe for a different release', () => {
    install(bin + '/pi');
    login();
    vi.mocked(spawnSync).mockClear();
    expect(() => login({ ...client, versionOutput: version + '.0' })).toThrow('Install pi 1.6.1');
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      bin + '/pi',
      ['--version'],
      expect.any(Object),
    );
  });

  it.each([
    ['codex', 'node'],
    ['opencode', 'sqlite3'],
  ] as const)('requires a native trusted %s helper before login', (owner, helper) => {
    install(bin + '/' + owner);
    const tool = '/usr/bin/' + helper;
    install(tool);
    login({ ...client, owner, helper });
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(join(root, tool), 0o775);
    expect(() => login({ ...client, owner, helper })).toThrow(tool);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('runs SQLite only after checking its fixed system path, and never passes ambient options', () => {
    install('/usr/bin/sqlite3');
    const args = [
      '-init',
      '/dev/null',
      '-readonly',
      '-batch',
      '-json',
      '/private/profile/grant.db',
      'select 1',
    ];
    const database = '/private/profile/grant.db';
    const read = () => HOST_LOGIN_RUNTIME.readDatabase(client, database, 'select 1');
    expect(read()).toBe(version);
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      '/usr/bin/sqlite3',
      args,
      expect.objectContaining({
        cwd: '/',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(join(root, 'usr/bin/sqlite3'), 0o775);
    expect(read).toThrow('/usr/bin/sqlite3');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('checks the child PATH even when executing a client by absolute path', () => {
    install(bin + '/pi');
    login();
    vi.mocked(spawnSync).mockClear();
    fs.unlinkSync(join(root, 'bin'));
    fs.mkdirSync(join(root, 'bin'));
    fs.chmodSync(join(root, 'bin'), 0o775);
    expect(() => login()).toThrow('/bin');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('checks the ELF interpreter and its ancestors before probing a dynamic client', () => {
    const loader = '/lib/ld-linux-aarch64.so.1';
    fs.symlinkSync('usr/lib', join(root, 'lib'));
    install('/usr' + loader);
    install(bin + '/pi', elf(loader));
    login();
    vi.mocked(spawnSync).mockClear();
    fs.chmodSync(join(root, 'usr/lib'), 0o775);
    expect(() => login()).toThrow('/usr/lib');
    install(bin + '/pi', elf('/tmp/loader'));
    expect(() => login()).toThrow('/tmp/loader');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('validates a Node package, its dependency files, its shebang and both system interpreters', () => {
    const pkg = home + '/.local/lib/node_modules/@earendil-works/pi-coding-agent';
    const script = pkg + '/dist/bundle/cli.js';
    const dependency = pkg + '/node_modules/dep/index.js';
    install('/usr/bin/env');
    install('/usr/bin/node');
    install(script, '#!/usr/bin/env node\n');
    install(pkg + '/package.json', '{}');
    install(dependency, 'export {}');
    link(bin + '/pi', script);
    for (const path of [dependency, '/usr/bin/node', '/usr/bin/env']) {
      login();
      expect(spawnSync).toHaveBeenCalledTimes(2);
      vi.mocked(spawnSync).mockClear();
      fs.chmodSync(join(root, path), 0o775);
      expect(() => login()).toThrow(path);
      expect(spawnSync).not.toHaveBeenCalled();
      fs.chmodSync(join(root, path), 0o755);
    }

    login();
    vi.mocked(spawnSync).mockClear();
    const alias = pkg + '/linked-module';
    fs.symlinkSync('node_modules/dep/index.js', join(root, alias));
    login();
    vi.mocked(spawnSync).mockClear();
    fs.unlinkSync(join(root, alias));
    fs.symlinkSync('/tmp/foreign-module', join(root, alias));
    expect(() => login()).toThrow(alias);
    expect(spawnSync).not.toHaveBeenCalled();
    fs.unlinkSync(join(root, alias));
    login();
    vi.mocked(spawnSync).mockClear();
    fs.mkdirSync(join(root, home, 'node_modules'));
    expect(() => login()).toThrow(home + '/node_modules');
    expect(spawnSync).not.toHaveBeenCalled();
    fs.rmdirSync(join(root, home, 'node_modules'));
    login();
    vi.mocked(spawnSync).mockClear();
    install(script, '#!/bin/sh\n');
    expect(() => login()).toThrow(script);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
