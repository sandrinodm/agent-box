import type { Stats } from 'node:fs';

import {
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as operatingSystem from 'node:os';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { ExecutableFilesystem, ExecutablePolicy } from './trusted-executable.ts';

vi.mock('node:os', { spy: true });

import { currentAccount } from './account.ts';
import { detectHostTarget, resolveTrustedExecutable } from './index.ts';
import { systemToolPath } from './trusted-executable.ts';

const account = { homedir: '/Users/fixture', uid: 1500 };
const local = account.homedir + '/.local/bin';
const pi = account.homedir + '/.pi';
const client = { consumer: 'host-login', client: 'fixture' } as const;
const provider = { consumer: 'provider' } as const;
const engine = { consumer: 'engine' } as const;

type Entry = Pick<Stats, 'mode' | 'uid' | 'gid'>;
type System = 'darwin' | 'linux';

function fixtureFilesystem(gid = 80) {
  const entries = new Map<string, Entry>();
  const links = new Map<string, string>();
  function add(path: string, mode: number, uid = account.uid) {
    if (path !== '/' && !entries.has(dirname(path))) {
      add(dirname(path), constants.S_IFDIR | 0o755, uid);
    }

    entries.set(path, { uid, gid, mode });
  }

  function link(path: string, destination: string, uid = account.uid) {
    add(path, constants.S_IFLNK | 0o777, uid);
    links.set(path, destination);
  }

  const fs: ExecutableFilesystem = {
    lstatSync: (path) => {
      const entry = entries.get(path);
      if (!entry) {
        throw new Error('Missing ' + path);
      }

      return entry;
    },
    readlinkSync: (path) => {
      const target = links.get(path);
      if (!target) {
        throw new Error('Unreadable link ' + path);
      }

      return target;
    },
    accessSync: () => {},
  };
  return { fs, entries, add, link };
}

function candidate(
  os: System,
  policy: ExecutablePolicy,
  launcher: string,
  filesystem: ExecutableFilesystem,
) {
  const name = launcher.slice(launcher.lastIndexOf('/') + 1);
  return resolveTrustedExecutable(
    {
      target: detectHostTarget(os, 'arm64'),
      policy,
      account,
      directory: dirname(launcher),
      filesystem,
    },
    name,
  );
}

function trustedResult(resolve: () => string): string | null {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unsafe executable path: ')) {
      return null;
    }

    throw error;
  }
}

describe.each<System>(['darwin', 'linux'])('%s executable trust', (os) => {
  it.each([
    {
      label: 'accepts a group-writable Homebrew descendant owned by GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o775,
      gid: 80,
      darwin: true,
      linux: false,
    },
    {
      label: 'refuses a group-writable Homebrew descendant owned by another group',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o775,
      gid: 81,
      darwin: false,
      linux: false,
    },
    {
      label: 'refuses the group-writable Homebrew root itself even with GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew',
      mode: 0o775,
      gid: 80,
      darwin: false,
      linux: false,
    },
    {
      label: 'refuses world-writable Homebrew descendants even with GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o777,
      gid: 80,
      darwin: false,
      linux: false,
    },
    {
      label: 'accepts a pnpm launcher targeting a binary below the pnpm root',
      bin: '/Users/fixture/Library/pnpm/bin',
      target: '/Users/fixture/Library/pnpm/global/fixture',
      darwin: true,
      linux: false,
    },
    {
      label: 'accepts a local launcher targeting a binary below the .local root',
      bin: '/Users/fixture/.local/bin',
      target: '/Users/fixture/.local/share/fixture',
      darwin: true,
      linux: true,
    },
    {
      label: 'refuses a group-writable .local descendant even with GID 80',
      bin: '/Users/fixture/.local/bin',
      target: '/Users/fixture/.local/share/fixture',
      writable: '/Users/fixture/.local/share',
      mode: 0o775,
      gid: 80,
      darwin: false,
      linux: false,
    },
    {
      label: 'refuses a foreign-owned ancestor of an account-owned target',
      bin: '/usr/bin',
      target: '/usr/lib/fixture/bin/fixture',
      foreignAncestor: '/usr/lib/fixture',
      darwin: false,
      linux: false,
    },
    {
      label: 'accepts a root-owned executable and ancestor chain',
      bin: '/usr/bin',
      target: '/usr/lib/fixture/bin/fixture',
      owner: 0,
      darwin: true,
      linux: true,
    },
    {
      label: 'refuses a target outside the trusted roots under /opt/other',
      bin: '/usr/bin',
      target: '/opt/other/bin/fixture',
      darwin: false,
      linux: false,
    },
    {
      label: 'accepts a target under /usr/local with safe modes',
      bin: '/usr/local/bin',
      target: '/usr/local/lib/fixture/bin/fixture',
      darwin: true,
      linux: true,
    },
  ])('host-login policy, $label (Darwin baseline)', (row) => {
    const fs = fixtureFilesystem();
    const launcher = row.bin + '/fixture';
    fs.link(launcher, row.target, row.owner);
    fs.add(row.target, constants.S_IFREG | 0o755, row.owner);
    if (row.writable) {
      fs.entries.set(row.writable, {
        mode: constants.S_IFDIR | row.mode,
        gid: row.gid,
        uid: account.uid,
      });
    }

    if (row.foreignAncestor) {
      fs.add(row.foreignAncestor, constants.S_IFDIR | 0o755, 1600);
    }

    const resolve = () => candidate(os, client, launcher, fs.fs);
    expect(trustedResult(resolve)).toBe(row[os] ? row.target : null);
  });

  it.each([
    {
      label: 'accepts a Homebrew target with mode 0755',
      target: '/opt/homebrew/Cellar/pass/1.0/bin/pass',
      mode: 0o755,
      darwin: true,
      linux: false,
    },
    {
      label: 'refuses a Homebrew target with mode 0775',
      target: '/opt/homebrew/Cellar/pass/1.0/bin/pass',
      mode: 0o775,
      darwin: false,
      linux: false,
    },
    {
      label: 'refuses a target under /opt/homebrew-other with mode 0755',
      target: '/opt/homebrew-other/bin/pass',
      mode: 0o755,
      darwin: false,
      linux: false,
    },
    {
      label: 'accepts a target under /usr/local with mode 0755',
      launcher: '/usr/local/bin/pass',
      target: '/usr/local/libexec/pass',
      mode: 0o755,
      darwin: true,
      linux: true,
    },
    {
      label: 'refuses a foreign-owned target with mode 0755',
      launcher: '/usr/local/bin/pass',
      target: '/usr/local/libexec/pass',
      mode: 0o755,
      uid: 1600,
      darwin: false,
      linux: false,
    },
    {
      label: 'refuses a group-writable target ancestor',
      launcher: '/usr/local/bin/pass',
      target: '/usr/local/libexec/pass',
      mode: 0o755,
      writableAncestor: '/usr/local/libexec',
      darwin: false,
      linux: false,
    },
  ])('provider policy, $label (Darwin baseline)', (row) => {
    const fs = fixtureFilesystem();
    const launcher = row.launcher ?? '/opt/homebrew/bin/pass';
    fs.link(launcher, row.target);
    fs.add(row.target, constants.S_IFREG | row.mode, row.uid);
    if (row.writableAncestor) {
      fs.add(row.writableAncestor, constants.S_IFDIR | 0o775);
    }

    const resolve = () => candidate(os, provider, launcher, fs.fs);
    expect(trustedResult(resolve)).toBe(row[os] ? row.target : null);
  });

  it('scopes a declared Pi installation to the Pi client', () => {
    const fs = fixtureFilesystem();
    const target = pi + '/bin/pi';
    fs.add(target, constants.S_IFREG | 0o755);
    fs.link(local + '/pi', target);
    fs.link(local + '/codex', target);
    fs.link('/usr/bin/pi', target);
    const declared = { consumer: 'host-login', client: 'pi', declaredRoots: [pi] } as const;
    expect(candidate(os, declared, local + '/pi', fs.fs)).toBe(target);
    expect(() => candidate(os, { ...declared, client: 'codex' }, local + '/codex', fs.fs)).toThrow(
      'Unsafe executable path',
    );
    expect(() => candidate(os, { ...declared, client: 'codex' }, '/usr/bin/pi', fs.fs)).toThrow(
      'Unsafe executable path',
    );
    expect(() => candidate(os, provider, '/usr/bin/pi', fs.fs)).toThrow('Unsafe executable path');
    for (const root of [
      '',
      account.homedir,
      account.homedir + '/',
      pi + '/../.pi',
      '.pi',
      '/Users',
    ]) {
      expect(() =>
        candidate(os, { ...declared, declaredRoots: [root] }, local + '/pi', fs.fs),
      ).toThrow('Unsafe executable path');
    }
  });

  it('accepts the user and system engine layouts only under the engine policy', () => {
    const fs = fixtureFilesystem();
    for (const [bin, root] of [
      [local, account.homedir + '/.smolvm'],
      ['/usr/local/bin', '/opt/smolvm'],
    ] as const) {
      const target = root + '/smolvm';
      fs.add(target, constants.S_IFREG | 0o755);
      const launcher = bin + '/smolvm';
      fs.link(launcher, target);
      expect(candidate(os, engine, launcher, fs.fs)).toBe(target);
      expect(candidate(os, engine, target, fs.fs)).toBe(target);
      expect(() => candidate(os, provider, launcher, fs.fs)).toThrow('Unsafe executable path');
      expect(() => candidate(os, { ...client, client: 'smolvm' }, launcher, fs.fs)).toThrow(
        'Unsafe executable path',
      );
    }

    for (const path of [
      local + '/pi',
      account.homedir + '/checkout/smolvm',
      pi + '/smolvm',
      '/opt/smolvm-extra/smolvm',
    ]) {
      fs.add(path, constants.S_IFREG | 0o755);
      expect(() => candidate(os, engine, path, fs.fs)).toThrow('Unsafe executable path');
    }
  });

  it('refuses group-writable engine components even in Homebrew', () => {
    const fs = fixtureFilesystem();
    const path = '/opt/homebrew/bin/smolvm';
    fs.add(path, constants.S_IFREG | 0o755);
    expect(trustedResult(() => candidate(os, engine, path, fs.fs))).toBe(
      os === 'darwin' ? path : null,
    );

    fs.add(dirname(path), constants.S_IFDIR | 0o775, 0);
    expect(() => candidate(os, engine, path, fs.fs)).toThrow('Unsafe executable path');
  });

  it('validates directory aliases and preserves the launcher name for multicall binaries', () => {
    const fs = fixtureFilesystem();
    fs.add('/usr/bin/busybox', constants.S_IFREG | 0o755, 0);
    fs.link('/bin', 'usr/bin', 0);
    fs.link('/usr/bin/pass', 'busybox');
    expect(candidate(os, provider, '/bin/pass', fs.fs)).toBe('/bin/pass');
    fs.link('/bin', 'usr/bin', 1600);
    expect(() => candidate(os, provider, '/bin/pass', fs.fs)).toThrow('/bin');
  });

  it('applies parent traversal after resolving links in relative destinations', () => {
    const fs = fixtureFilesystem();
    const bin = '/usr/local/bin';
    fs.link(bin + '/fixture', '../link/../fixture');
    fs.link('/usr/local/link', 'safe/subdir');
    fs.add('/usr/local/safe/subdir', constants.S_IFDIR | 0o755);
    fs.add('/usr/local/safe/fixture', constants.S_IFREG | 0o755);
    expect(candidate(os, client, bin + '/fixture', fs.fs)).toBe('/usr/local/safe/fixture');
    fs.add('/usr/local/safe/subdir', constants.S_IFDIR | 0o777);
    expect(() => candidate(os, client, bin + '/fixture', fs.fs)).toThrow('/usr/local/safe/subdir');
  });

  it('identifies writable launcher ancestors, including staff-owned system directories', () => {
    const fs = fixtureFilesystem();
    fs.link('/usr/local/bin/pass', '/usr/bin/pass', 0);
    fs.add('/usr/bin/pass', constants.S_IFREG | 0o755, 0);
    const resolve = () => candidate(os, provider, '/usr/local/bin/pass', fs.fs);
    const login = () => candidate(os, { ...client, client: 'pass' }, '/usr/local/bin/pass', fs.fs);
    expect(resolve()).toBe('/usr/bin/pass');
    expect(login()).toBe('/usr/bin/pass');
    for (const path of ['/usr/local/bin', '/usr/local', '/usr', '/']) {
      fs.add(path, constants.S_IFDIR | 0o775, 0);
      expect(resolve).toThrow(path);
      expect(login).toThrow(path);
      fs.add(path, constants.S_IFDIR | 0o755, 0);
    }
  });

  it('requires trusted ownership on every link and safe directories on every hop', () => {
    const fs = fixtureFilesystem();
    const launcher = '/usr/bin/pass';
    fs.link(launcher, '/usr/local/libexec/indirect');
    fs.link('/usr/local/libexec/indirect', '/usr/local/libexec/pass');
    fs.add('/usr/local/libexec/pass', constants.S_IFREG | 0o700);
    const resolve = () => candidate(os, provider, launcher, fs.fs);
    expect(resolve()).toBe('/usr/local/libexec/pass');
    fs.link('/usr/local/libexec/indirect', '/usr/local/libexec/pass', 1600);
    expect(resolve).toThrow('/usr/local/libexec/indirect');
    fs.link(launcher, '/tmp/indirect');
    fs.link('/tmp/indirect', '/usr/local/libexec/pass');
    fs.add('/tmp', constants.S_IFDIR | 0o1777);
    expect(resolve).toThrow('/tmp');
  });

  it.each(['self', 'cycle', 'missing', 'unreadable'])('refuses a %s symlink', (kind) => {
    const fs = fixtureFilesystem();
    const path = '/usr/bin/pass';
    fs.link(path, kind === 'self' ? 'pass' : 'other');
    if (kind === 'cycle') {
      fs.link('/usr/bin/other', 'pass');
    }

    if (kind === 'unreadable') {
      fs.add('/usr/bin/other', constants.S_IFLNK | 0o777);
    }

    expect(() => candidate(os, provider, path, fs.fs)).toThrow(
      /Unsafe executable path|Missing|Unreadable link/u,
    );
  });

  it.each([
    constants.S_IFREG | 0o644,
    constants.S_IFDIR | 0o755,
    constants.S_IFIFO | 0o755,
    constants.S_IFREG | 0o757,
  ])('refuses non-executable, non-regular or world-writable target mode %i', (mode) => {
    const fs = fixtureFilesystem();
    fs.add('/usr/bin/pass', mode);
    expect(() => candidate(os, provider, '/usr/bin/pass', fs.fs)).toThrow('Unsafe executable path');
  });

  it.each(['mode', 'uid', 'gid'] as const)(
    'fails closed on missing or invalid %s metadata',
    (field) => {
      const fs = fixtureFilesystem();
      fs.add('/usr/bin/pass', constants.S_IFREG | 0o755);
      const info = fs.fs.lstatSync('/usr');
      for (const value of [undefined, Number.NaN, -1]) {
        fs.entries.set('/usr', { ...info, [field]: value });
        expect(() => candidate(os, provider, '/usr/bin/pass', fs.fs)).toThrow('/usr');
      }
    },
  );

  it.each(['/usr/local-else/bin/pass', '/usr/lib/pass', account.homedir + '/.nvm/bin/pass'])(
    'refuses provider target %s',
    (target) => {
      const fs = fixtureFilesystem();
      fs.add(target, constants.S_IFREG | 0o755);
      fs.link('/usr/bin/pass', target);
      expect(() => candidate(os, provider, '/usr/bin/pass', fs.fs)).toThrow(
        'Unsafe executable path',
      );
    },
  );

  it('requires an absolute fixed directory, a plain command name and a known account', () => {
    const fs = fixtureFilesystem();
    fs.add('/usr/bin/pass', constants.S_IFREG | 0o755);
    const lookup = {
      target: detectHostTarget(os, 'x64'),
      account,
      policy: provider,
      directory: '/usr/bin',
      filesystem: fs.fs,
    };
    for (const directory of [
      'usr/bin',
      '',
      '/usr/local/../bin',
      '/usr/bin/',
      local,
      '/usr/bin/subdir',
    ]) {
      expect(() => resolveTrustedExecutable({ ...lookup, directory }, 'pass')).toThrow(
        /Unsafe executable path|requires a command name/u,
      );
    }

    for (const name of ['', '.', '..', '/usr/bin/pass', '../bin/pass', 'pass\0']) {
      expect(() => resolveTrustedExecutable(lookup, name)).toThrow('requires a command name');
    }

    for (const homedir of ['.', '/', '/home/user/../fixture']) {
      expect(() =>
        resolveTrustedExecutable({ ...lookup, account: { ...account, homedir } }, 'pass'),
      ).toThrow('known host and account');
    }

    expect(() =>
      resolveTrustedExecutable({ ...lookup, account: { ...account, uid: Number.NaN } }, 'pass'),
    ).toThrow('known host and account');
    expect(() =>
      resolveTrustedExecutable({ ...lookup, target: detectHostTarget('other') }, 'pass'),
    ).toThrow('known host and account');
  });

  it('requires OS execute access through the original launcher', () => {
    const fs = fixtureFilesystem();
    fs.link('/bin', 'usr/bin');
    fs.add('/usr/bin/pass', constants.S_IFREG | 0o700, 0);
    const restricted = {
      ...fs.fs,
      accessSync: (path: string, mode: number) => {
        throw new Error(`Denied ${path} mode ${mode}`);
      },
    };
    expect(() => candidate(os, provider, '/bin/pass', restricted)).toThrow(
      `Denied /bin/pass mode ${constants.X_OK}`,
    );
  });

  it('refuses to resolve a system helper through a client-private installation', () => {
    const fs = fixtureFilesystem();
    fs.add(pi + '/node', constants.S_IFREG | 0o755);
    fs.link('/usr/bin/node', pi + '/node');
    const policy = { consumer: 'host-login', client: 'pi', declaredRoots: [pi] } as const;
    expect(() => candidate(os, policy, '/usr/bin/node', fs.fs)).toThrow('Unsafe executable path');
  });

  it('uses native filesystem permissions for a private Pi installation', () => {
    const user = userInfo();
    const homedir = mkdtempSync(join(realpathSync(user.homedir), '.abx-resolver-'));
    try {
      const directory = join(homedir, '.local/bin');
      const root = join(homedir, '.pi');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      mkdirSync(root, { mode: 0o700 });
      const target = join(root, 'pi');
      writeFileSync(target, '', { mode: 0o700 });
      symlinkSync('../../.pi/pi', join(directory, 'pi'));
      const resolve = () =>
        resolveTrustedExecutable(
          {
            target: detectHostTarget(os, 'arm64'),
            account: { uid: user.uid, homedir },
            directory,
            policy: { consumer: 'host-login', client: 'pi', declaredRoots: [root] },
          },
          'pi',
        );
      expect(resolve()).toBe(target);
      chmodSync(root, 0o777);
      expect(resolve).toThrow(root);
    } finally {
      rmSync(homedir, { recursive: true, force: true });
    }
  });
});

describe.each([
  { policy: client, path: local + '/fixture' },
  { policy: engine, path: local + '/smolvm' },
  { policy: provider, path: '/usr/local/bin/pass' },
])('Linux executable permissions for $policy.consumer', ({ policy, path }) => {
  it.each([
    { mode: 0o755, accepted: true },
    { mode: 0o775, accepted: false },
    { mode: 0o757, accepted: false },
  ])('checks mode $mode on a primary-group directory and executable', ({ mode, accepted }) => {
    const tree = fixtureFilesystem(account.uid);
    tree.add(path, constants.S_IFREG | 0o755);
    for (const entry of [dirname(path), path]) {
      const kind = entry === path ? constants.S_IFREG : constants.S_IFDIR;
      tree.add(entry, kind | mode);
      expect(trustedResult(() => candidate('linux', policy, path, tree.fs))).toBe(
        accepted ? path : null,
      );
      tree.add(entry, kind | 0o755);
    }
  });
});

describe('Linux executable trust with environment-derived runtime identity', () => {
  it.each([
    'other:x:2000:1700::/home/other:/bin/sh',
    'dev:x:1500:1700::relative:/bin/sh',
    'dev:x:1500:1700::/home/dev:/bin/sh\nother:x:01500:1701::/home/other:/bin/sh',
    'dev:x:1500:1700::/home/dev:/bin/sh\ndev:x:2000:2000::/home/other:/bin/sh',
  ])('refuses an absent, invalid or ambiguous uid record', (passwd) => {
    expect(() => currentAccount('linux', 1500, () => passwd)).toThrow('NSS');
  });

  it.each([undefined, 'root', 'other'])('uses the uid record when USER is %s', (user) => {
    vi.stubEnv('USER', user);
    vi.stubEnv('HOME', '/spoofed');
    const runtime = vi.spyOn(operatingSystem, 'userInfo').mockReturnValue({
      ...userInfo(),
      username: user ?? 'unknown',
      homedir: '/spoofed',
      gid: 999,
    });
    try {
      const passwd = 'dev:x:1500:1700::/home/dev:/bin/sh';
      const lookup = vi.fn<(uid: number) => string>(() => passwd);
      const owner = currentAccount('linux', 1500, lookup);
      expect(lookup).toHaveBeenCalledWith(1500);
      expect(owner).toEqual({ uid: 1500, gid: 1700, username: 'dev', homedir: '/home/dev' });

      const directory = owner.homedir + '/.local/bin';
      const path = directory + '/smolvm';
      const tree = fixtureFilesystem();
      tree.add(path, constants.S_IFREG | 0o755);
      const resolve = () =>
        resolveTrustedExecutable(
          {
            target: detectHostTarget('linux'),
            policy: engine,
            directory,
            account: owner,
            filesystem: tree.fs,
          },
          'smolvm',
        );
      for (const mode of [0o755, 0o775]) {
        tree.entries.set(directory, {
          uid: owner.uid,
          gid: owner.gid,
          mode: constants.S_IFDIR | mode,
        });
        expect(trustedResult(resolve)).toBe(mode === 0o755 ? path : null);
      }
    } finally {
      runtime.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

const COREUTILS = '/usr/lib/cargo/bin/coreutils';
const SYSTEM_NAMES = ['env', 'timeout', 'mkfifo', 'sleep', 'sha256sum', 'rm', 'bash'];

function systemLayout(ubuntu: boolean) {
  const fs = fixtureFilesystem(0);
  const executable = constants.S_IFREG | 0o755;
  fs.link('/bin', 'usr/bin', 0);
  for (const name of SYSTEM_NAMES) {
    const path = '/usr/bin/' + name;
    if (!ubuntu || name === 'bash') {
      fs.add(path, executable, 0);
      continue;
    }

    const target = name === 'rm' ? '/usr/bin/gnurm' : COREUTILS + '/' + name;
    fs.add(target, executable, 0);
    fs.link(path, name === 'env' ? '../lib/cargo/bin/coreutils/env' : target, 0);
  }

  return fs;
}

describe('Linux distribution tools', () => {
  it.each([
    ['Ubuntu uutils', true],
    ['Debian GNU', false],
  ] as const)('executes each checked launcher in the %s layout', (_label, ubuntu) => {
    const { fs } = systemLayout(ubuntu);
    for (const name of SYSTEM_NAMES) {
      const path = '/usr/bin/' + name;
      expect(systemToolPath(path, 'linux', fs)).toBe(path);
    }

    expect(systemToolPath('/bin/rm', 'linux', fs)).toBe('/bin/rm');
    expect(systemToolPath('/bin/sleep', 'linux', fs)).toBe('/bin/sleep');
  });

  it('accepts a shared multicall binary under /usr/libexec only for the system lookup', () => {
    const fs = systemLayout(true);
    fs.link(COREUTILS + '/env', '/usr/libexec/coreutils', 0);
    fs.add('/usr/libexec/coreutils', constants.S_IFREG | 0o755, 0);
    expect(systemToolPath('/usr/bin/env', 'linux', fs.fs)).toBe('/usr/bin/env');
    expect(() => candidate('linux', provider, '/usr/bin/env', fs.fs)).toThrow('/usr/lib');
  });

  it('identifies a group-writable intermediate directory', () => {
    const fs = systemLayout(true);
    fs.add('/usr/lib/cargo', constants.S_IFDIR | 0o775, 0);
    expect(() => systemToolPath('/usr/bin/env', 'linux', fs.fs)).toThrow(
      '/usr/lib/cargo (writable by group or others)',
    );
  });

  it('requires root ownership even for a target owned by the invoking user', () => {
    const fs = systemLayout(true);
    fs.add(COREUTILS + '/sleep', constants.S_IFREG | 0o755, account.uid);
    expect(() => systemToolPath('/bin/sleep', 'linux', fs.fs)).toThrow(
      COREUTILS + '/sleep (must be owned by root)',
    );
  });

  it('refuses a root-owned target outside /usr', () => {
    const fs = systemLayout(true);
    fs.link('/usr/bin/timeout', '/opt/tools/timeout', 0);
    fs.add('/opt/tools/timeout', constants.S_IFREG | 0o755, 0);
    expect(() => systemToolPath('/usr/bin/timeout', 'linux', fs.fs)).toThrow('/opt (outside /usr)');
  });
});
