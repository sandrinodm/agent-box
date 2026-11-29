import type { Stats } from 'node:fs';

import { decodeJson, HostGrantRejectedError } from '@agent-box/agent-api';
import * as platform from '@agent-box/host-platform';
import { detectHostTarget } from '@agent-box/host-platform';
import * as childProcess from 'node:child_process';

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs', { spy: true });
vi.mock('@agent-box/host-platform', { spy: true });
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { HostLoginCommand } from './command.ts';

import { hostLoginBinary } from '../../platform/host-login.ts';
import { HOST_LOGIN_RUNTIME } from './command.ts';

const {
  realpathSync: realPath,
  statSync: realStatSync,
  openSync: realOpen,
} = await vi.importActual<typeof fs>('node:fs');
const { spawnSync: realSpawnSync } =
  await vi.importActual<typeof childProcess>('node:child_process');

const SQLITE = '/usr/bin/sqlite3';
const VERSION = '9.9.9';
const PARENT_STEPS = 12;
const DIRECTORY_MODE = 0o777;
const PRIVATE_DIRECTORY = 0o700;
const SYSTEM_NODE = '/usr/bin/node';
const SYSTEM_NODE_MODE = 0o755;
const DARWIN_HOME = '/Users/fixture';
const DARWIN_SYSTEM_BIN = ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'];
const ACCOUNT_UID = 1500;
const FIXTURE_ACCOUNT = {
  homedir: DARWIN_HOME,
  username: 'fixture',
  uid: ACCOUNT_UID,
  gid: 1500,
  shell: '/bin/sh',
};

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-host-command-'));
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const commandFor = (owner: string, versionOutput: string): HostLoginCommand => ({
  target: detectHostTarget(),
  owner,
  version: VERSION,
  versionOutput,
  environment: {},
  trustedRoots: [],
});

const escapingOwner = (target: string): string => '../'.repeat(PARENT_STEPS) + target.slice(1);

const versionOf = (binary: string): string =>
  spawnSync(binary, ['--version'], { encoding: 'utf8' }).stdout.trim();

const darwinCommand = (owner: string) => ({
  ...commandFor(owner, VERSION),
  target: detectHostTarget('darwin', 'arm64'),
});

function mockInstall(
  launcher: string,
  target: string,
  metadata?: (path: string, info: Stats) => Stats,
) {
  const file = join(directory, 'fixture');
  writeFileSync(file, '', { mode: 0o755 });
  const lookup = vi.fn<(path: string) => void>();
  const filesystem: { lstatSync: (path: string) => Stats; readlinkSync: (path: string) => string } =
    fs;
  vi.spyOn(filesystem, 'lstatSync').mockImplementation((path) => {
    if (path.endsWith('/bin/fixture') || path.endsWith('/bin/node')) {
      lookup(path);
    }

    let info = realStatSync(directory);
    if (path === launcher && launcher !== target) {
      info.mode = fs.constants.S_IFLNK | 0o777;
    } else if (path === target) {
      info = realStatSync(file);
    } else if (path.endsWith('/bin/fixture') || path.endsWith('/bin/node')) {
      throw new Error('Fixture binary is absent');
    }

    info.uid = ACCOUNT_UID;
    return metadata?.(path, info) ?? info;
  });
  vi.spyOn(filesystem, 'readlinkSync').mockReturnValue(target);
  vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
  vi.spyOn(fs, 'realpathSync').mockImplementation((path) =>
    path === launcher ? target : String(path),
  );
  return lookup;
}

type DarwinPolicyFixture = {
  label: string;
  bin: string;
  target: string;
  writable?: string;
  mode?: number;
  gid?: number;
  foreignAncestor?: string;
  owner?: number;
};

const spySpawnVersion = () =>
  vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
    pid: 0,
    output: [],
    stdout: VERSION,
    stderr: '',
    status: 0,
    signal: null,
  });

const runDarwinPolicyFixture = (
  fixture: DarwinPolicyFixture,
  check: (capture: () => string, spawn: ReturnType<typeof spySpawnVersion>) => void,
): void => {
  const account = vi.spyOn(platform, 'currentAccount').mockReturnValue(FIXTURE_ACCOUNT);
  mockInstall(fixture.bin + '/fixture', fixture.target, (path, info) => {
    const owner = fixture.owner ?? ACCOUNT_UID;
    return Object.assign(info, {
      mode:
        path === fixture.writable && fixture.mode !== undefined
          ? (info.mode & ~0o777) | fixture.mode
          : info.mode,
      gid: path === fixture.writable && fixture.gid !== undefined ? fixture.gid : 0,
      uid: path === fixture.foreignAncestor ? 1600 : owner,
    });
  });
  const spawn = spySpawnVersion();
  try {
    check(() => HOST_LOGIN_RUNTIME.capture(darwinCommand('fixture'), []), spawn);
  } finally {
    spawn.mockRestore();
    account.mockRestore();
  }
};

describe('Darwin host-login command policy', () => {
  it('searches the fixed system and account-home bin directories in order', () => {
    const account = vi.spyOn(platform, 'currentAccount').mockReturnValue(FIXTURE_ACCOUNT);
    const lookup = mockInstall('', '');
    try {
      expect(() => HOST_LOGIN_RUNTIME.capture(darwinCommand('fixture'), [])).toThrow(
        /in a trusted system/u,
      );
      expect(lookup.mock.calls).toEqual(
        [...DARWIN_SYSTEM_BIN, '/Users/fixture/.local/bin', '/Users/fixture/Library/pnpm/bin'].map(
          (bin) => [bin + '/fixture'],
        ),
      );
    } finally {
      account.mockRestore();
    }
  });

  it('searches only the four system directories for node after pinning the client', () => {
    const binary = '/usr/bin/fixture';
    const account = vi.spyOn(platform, 'currentAccount').mockReturnValue(FIXTURE_ACCOUNT);
    const lookup = mockInstall(binary, binary);
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
      pid: 0,
      output: [],
      stdout: VERSION,
      stderr: '',
      status: 0,
      signal: null,
    });
    try {
      expect(() => HOST_LOGIN_RUNTIME.captureProgram(darwinCommand('fixture'), '0', [])).toThrow(
        'Install node in a trusted system',
      );
      expect(lookup.mock.calls).toEqual([
        ['/usr/bin/fixture'],
        ['/usr/bin/node'],
        ['/bin/node'],
        ['/opt/homebrew/bin/node'],
        ['/usr/local/bin/node'],
      ]);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual([binary, ['--version']]);
    } finally {
      spawn.mockRestore();
      account.mockRestore();
    }
  });

  it('reads databases with the fixed sqlite3 binary and read-only arguments', () => {
    vi.spyOn(platform, 'currentAccount').mockReturnValue(FIXTURE_ACCOUNT);
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
      pid: 0,
      output: [],
      stdout: '[{"value":1}]',
      stderr: '',
      status: 0,
      signal: null,
    });
    try {
      const database = '/fixture/profile/credentials.db';
      const query = 'select 1 as value;';
      const command = {
        ...darwinCommand('fixture'),
        environment: { HOME: '/fixture/profile' },
      };
      expect(HOST_LOGIN_RUNTIME.readDatabase(command, database, query)).toBe('[{"value":1}]');
      expect(spawn.mock.calls).toEqual([
        [
          '/usr/bin/sqlite3',
          ['-init', '/dev/null', '-readonly', '-batch', '-json', database, query],
          expect.objectContaining({
            cwd: '/',
            env: {
              HOME: '/fixture/profile',
              PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
              LANG: 'en_US.UTF-8',
              RUST_LOG: 'off',
            },
          }),
        ],
      ]);
    } finally {
      spawn.mockRestore();
    }
  });

  it.each<DarwinPolicyFixture>([
    {
      label: 'accepts a group-writable Homebrew descendant owned by GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o775,
      gid: 80,
    },
    {
      label: 'accepts a pnpm launcher targeting a binary below the pnpm root',
      bin: '/Users/fixture/Library/pnpm/bin',
      target: '/Users/fixture/Library/pnpm/global/fixture',
    },
    {
      label: 'accepts a local launcher targeting a binary below the .local root',
      bin: '/Users/fixture/.local/bin',
      target: '/Users/fixture/.local/share/fixture',
    },
    {
      label: 'accepts a root-owned executable and ancestor chain',
      bin: '/usr/bin',
      target: '/usr/lib/fixture/bin/fixture',
      owner: 0,
    },
    {
      label: 'accepts a target under /usr/local with safe modes',
      bin: '/usr/local/bin',
      target: '/usr/local/lib/fixture/bin/fixture',
    },
  ])('$label', (fixture) => {
    runDarwinPolicyFixture(fixture, (capture, spawn) => {
      expect(capture()).toBe(VERSION);
      const options = expect.objectContaining({
        cwd: '/',
        env: {
          PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
          LANG: 'en_US.UTF-8',
          RUST_LOG: 'off',
        },
      });
      expect(spawn.mock.calls).toEqual([
        [fixture.target, ['--version'], options],
        [fixture.target, [], options],
      ]);
    });
  });

  it.each<DarwinPolicyFixture>([
    {
      label: 'refuses a group-writable Homebrew descendant owned by another group',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o775,
      gid: 81,
    },
    {
      label: 'refuses the group-writable Homebrew root itself even with GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew',
      mode: 0o775,
      gid: 80,
    },
    {
      label: 'refuses world-writable Homebrew descendants even with GID 80',
      bin: '/opt/homebrew/bin',
      target: '/opt/homebrew/Cellar/fixture/1.0/bin/fixture',
      writable: '/opt/homebrew/Cellar',
      mode: 0o777,
      gid: 80,
    },
    {
      label: 'refuses a group-writable .local descendant even with GID 80',
      bin: '/Users/fixture/.local/bin',
      target: '/Users/fixture/.local/share/fixture',
      writable: '/Users/fixture/.local/share',
      mode: 0o775,
      gid: 80,
    },
    {
      label: 'refuses a foreign-owned ancestor of an account-owned target',
      bin: '/usr/bin',
      target: '/usr/lib/fixture/bin/fixture',
      foreignAncestor: '/usr/lib/fixture',
    },
    {
      label: 'refuses a target outside the trusted roots under /opt/other',
      bin: '/usr/bin',
      target: '/opt/other/bin/fixture',
    },
  ])('$label', (fixture) => {
    runDarwinPolicyFixture(fixture, (capture, spawn) => {
      expect(capture).toThrow(/in a trusted system/u);
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});

describe('HOST_LOGIN_RUNTIME trusted binaries', () => {
  it('runs a binary from a system directory when its version matches the pin', () => {
    const command = commandFor('true', versionOf('/usr/bin/true'));
    const expected = spawnSync('/usr/bin/true', [], { encoding: 'utf8' });
    expect(expected.status).toBe(0);
    expect(HOST_LOGIN_RUNTIME.capture(command, [])).toBe(expected.stdout);
  });

  it('refuses a system binary whose version differs from the pin', () => {
    const command = commandFor('true', 'not the pinned release');
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(
      'Install true 9.9.9 for host authentication.',
    );
  });

  it('refuses a binary that is not installed in any trusted directory', () => {
    const command = commandFor('abx-no-such-binary', '');
    const locations =
      command.target.os === 'darwin' ? 'system, Homebrew or user' : 'system or user';
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(
      `Install abx-no-such-binary in a trusted ${locations} binary directory.`,
    );
  });

  it('refuses an executable outside the allowed roots and never runs it', () => {
    const marker = join(directory, 'ran');
    const evil = join(directory, 'evil');
    writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(evil, 0o755);
    const command = commandFor(escapingOwner(evil), '');
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(/in a trusted system/u);
    expect(() => HOST_LOGIN_RUNTIME.login(command, [])).toThrow(/in a trusted system/u);
    expect(existsSync(marker)).toBe(false);
  });

  it('ignores a declared trusted root outside the user home', () => {
    const marker = join(directory, 'ran');
    const evil = join(directory, 'evil');
    writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(evil, 0o755);
    const command = {
      ...commandFor(escapingOwner(evil), ''),
      trustedRoots: [realpathSync(directory)],
    };
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(/trusted system/u);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a directory where a binary is expected', () => {
    const command = commandFor(escapingOwner('/usr'), '');
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(/trusted system/u);
  });

  it('refuses a binary reached through a symlink that leaves the allowed roots', () => {
    const target = join(directory, 'target');
    writeFileSync(target, '#!/bin/sh\n');
    chmodSync(target, 0o755);
    const link = join(directory, 'link');
    symlinkSync(target, link);
    const command = commandFor(escapingOwner(link), '');
    expect(() => HOST_LOGIN_RUNTIME.capture(command, [])).toThrow(/trusted system/u);
  });

  it('runs a pinned login without capturing it', () => {
    const command = commandFor('true', versionOf('/usr/bin/true'));
    expect(() => HOST_LOGIN_RUNTIME.login(command, [])).not.toThrow();
  });

  it('stops before the login when the native version check fails', () => {
    const command = commandFor('false', '');
    expect(() => HOST_LOGIN_RUNTIME.login(command, [])).toThrow(
      'Native false could not read or refresh this login. Retry the operation.',
    );
  });
});

// Lays out Pi's installer in a fixture home: the binary below ~/.pi, linked from ~/.local/bin.
const installPi = (home: string): string => {
  const binary = join(home, '.pi', 'bin', 'pi');
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, '#!/bin/sh\n');
  chmodSync(binary, 0o755);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  symlinkSync(binary, join(home, '.local', 'bin', 'pi'));
  return binary;
};

const findPi = (system: string, home: string, roots: ReadonlyArray<string>): string =>
  hostLoginBinary(
    {
      ...commandFor('pi', VERSION),
      target: detectHostTarget(system, 'arm64'),
      trustedRoots: roots,
    },
    'pi',
    [join(home, '.local/bin')],
  );

describe.each(['darwin', 'linux'])('findTrustedBinary declared roots on %s', (system) => {
  let privateHome: string | undefined;
  let home: string;
  let binary: string;

  beforeEach(() => {
    const account = userInfo();
    const accountHome = realPath(account.homedir);
    privateHome = mkdtempSync(join(accountHome, '.abx-host-command-'));
    home = realPath(privateHome);
    const stat = realStatSync(home);
    if (
      dirname(home) !== accountHome ||
      stat.uid !== account.uid ||
      (stat.mode & DIRECTORY_MODE) !== PRIVATE_DIRECTORY
    ) {
      throw new Error(
        'Expected a private, account-owned directory directly below the account home.',
      );
    }

    binary = installPi(home);
    vi.spyOn(platform, 'currentAccount').mockReturnValue({ ...account, homedir: home });
  });

  afterEach(() => {
    if (privateHome !== undefined) {
      rmSync(privateHome, { recursive: true, force: true });
      privateHome = undefined;
    }
  });

  it('trusts a binary below a root the client declared strictly below the user home', () => {
    expect(findPi(system, home, [join(home, '.pi')])).toBe(binary);
  });

  it('refuses the same binary for a client that declared no roots', () => {
    expect(findPi(system, home, [join(home, '.pi')])).toBe(binary);
    expect(() => findPi(system, home, [])).toThrow(/trusted system/u);
  });

  it('refuses a declared root that is the home itself, unnormalized or outside the home', () => {
    expect(findPi(system, home, [join(home, '.pi')])).toBe(binary);
    expect(() => findPi(system, home, [home])).toThrow(/trusted system/u);
    expect(() => findPi(system, home, [home + sep])).toThrow(/trusted system/u);
    expect(() => findPi(system, home, [join(home, '.pi') + '/../.pi'])).toThrow(/trusted system/u);
    expect(() => findPi(system, home, ['.pi'])).toThrow(/trusted system/u);
    expect(() => findPi(system, home, [dirname(home)])).toThrow(/trusted system/u);
  });
});

describe('HOST_LOGIN_RUNTIME.captureProgram', () => {
  beforeEach(async () => {
    vi.spyOn(platform, 'currentAccount').mockReturnValue(userInfo());
    const { lstatSync, accessSync } = await vi.importActual<typeof fs>('node:fs');
    vi.spyOn(fs, 'lstatSync').mockImplementation((path) => {
      if (path !== SYSTEM_NODE) {
        return lstatSync(path);
      }

      // The runner's node may sit in a group-writable tool cache; present it as a system install.
      const stats = lstatSync(realPath(process.execPath));
      stats.mode = (stats.mode & fs.constants.S_IFMT) | SYSTEM_NODE_MODE;
      return stats;
    });
    vi.spyOn(fs, 'accessSync').mockImplementation((path, mode) =>
      accessSync(path === SYSTEM_NODE ? process.execPath : path, mode),
    );
    vi.spyOn(fs, 'realpathSync').mockImplementation((path) =>
      path === SYSTEM_NODE ? SYSTEM_NODE : realPath(path),
    );
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags) =>
      realOpen(path === SYSTEM_NODE ? process.execPath : path, flags),
    );
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((file, args, options) => {
      return realSpawnSync(file === SYSTEM_NODE ? process.execPath : file, args, options);
    });
  });

  it('runs the program under node with the pinned binary path followed by its arguments', () => {
    const command = commandFor('true', versionOf('/usr/bin/true'));
    const program = String.raw`process.stdout.write(process.argv.slice(1).join('\n'));`;
    const output = HOST_LOGIN_RUNTIME.captureProgram(command, program, ['first', 'second']);
    const [binary, ...args] = output.split('\n');
    expect(binary?.endsWith('/true')).toBe(true);
    expect(args).toEqual(['first', 'second']);
    expect(childProcess.spawnSync).toHaveBeenLastCalledWith(
      SYSTEM_NODE,
      ['-e', program, '--', binary, 'first', 'second'],
      expect.any(Object),
    );
  });

  it('checks the pinned version before running the program', () => {
    const marker = join(directory, 'ran');
    const program = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');`;
    const command = commandFor('true', 'not the pinned release');
    expect(() => HOST_LOGIN_RUNTIME.captureProgram(command, program, [])).toThrow(
      'Install true 9.9.9 for host authentication.',
    );
    expect(childProcess.spawnSync).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\/true$/u),
      ['--version'],
      expect.any(Object),
    );
    expect(existsSync(marker)).toBe(false);
  });
});

const createTestDatabase = (): string => {
  const path = join(directory, `state-${crypto.randomUUID()}.db`);
  const created = spawnSync(SQLITE, [path, 'create table t (v text); insert into t values (1);']);
  expect(created.status).toBe(0);
  return path;
};

const readDatabaseAttempt =
  (command: HostLoginCommand, query: string): (() => string) =>
  () =>
    HOST_LOGIN_RUNTIME.readDatabase(command, createTestDatabase(), query);

describe('HOST_LOGIN_RUNTIME.readDatabase', () => {
  beforeEach(() => {
    if (!existsSync(SQLITE)) {
      throw new Error(`Install ${SQLITE} to run the read-only database checks.`);
    }
  });

  const command = commandFor('codex', '');

  it('returns the JSON rows of a read-only query', () => {
    const output = HOST_LOGIN_RUNTIME.readDatabase(
      command,
      createTestDatabase(),
      'select v from t;',
    );
    expect(decodeJson(output)).toEqual([{ v: '1' }]);
  });

  it('does not let a query write to the database', () => {
    const path = createTestDatabase();
    expect(() => HOST_LOGIN_RUNTIME.readDatabase(command, path, 'delete from t;')).toThrow(
      'Native codex could not read or refresh this login. Retry the operation.',
    );
    expect(decodeJson(HOST_LOGIN_RUNTIME.readDatabase(command, path, 'select v from t;'))).toEqual([
      { v: '1' },
    ]);
  });

  it('maps a revoked-grant diagnostic to a rejected grant', () => {
    const attempt = readDatabaseAttempt(command, 'select * from invalid_grant;');
    expect(attempt).toThrow(HostGrantRejectedError);
    expect(attempt).toThrow('The codex grant was rejected. Create a new host login profile.');
  });

  it('reports other failures generically without echoing native output', () => {
    const attempt = readDatabaseAttempt(command, 'select * from secret_table;');
    expect(attempt).toThrow(
      'Native codex could not read or refresh this login. Retry the operation.',
    );
    expect(attempt).not.toThrow(HostGrantRejectedError);
  });

  it('fails when the database does not exist', () => {
    expect(() =>
      HOST_LOGIN_RUNTIME.readDatabase(command, join(directory + sep, 'missing.db'), 'select 1;'),
    ).toThrow('could not read or refresh');
  });
});
