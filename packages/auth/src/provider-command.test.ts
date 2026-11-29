import type { ExecutableFilesystem } from '@agent-box/host-platform';

import * as platform from '@agent-box/host-platform';
import { detectHostTarget } from '@agent-box/host-platform';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
vi.mock('@agent-box/host-platform', { spy: true });
vi.mock('node:os', { spy: true });

import {
  constants,
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_PROVIDER_OUTPUT_BYTES, providerRuntime } from './provider-command.ts';

const HOST_PROVIDER_RUNTIME = providerRuntime();
const PARENT_STEPS = 12;
const OVERSIZED_OUTPUT_BYTES = MAX_PROVIDER_OUTPUT_BYTES + 1;
const TRUST_MESSAGE = /in a trusted system(?: or Homebrew)? binary directory\.$/u;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-provider-command-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// These operands attempt to leave the fixed lookup directories and reach a fixture file.
const escaping = (target: string): string => '../'.repeat(PARENT_STEPS) + target.slice(1);

const capture = (
  command: string,
  args: Array<string> = [],
  environment?: Record<string, string>,
): string => HOST_PROVIDER_RUNTIME.capture({ command, args, environment });

const PROVIDER_PLATFORMS = [
  {
    label: 'Darwin',
    system: 'darwin',
    home: '/Users/fixture',
    path: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin',
    candidates: ['/usr/bin/pass', '/bin/pass', '/opt/homebrew/bin/pass', '/usr/local/bin/pass'],
    locale: ['en_US.UTF-8', 'POSIX'],
  },
  {
    label: 'Linux',
    system: 'linux',
    home: '/home/fixture',
    path: '/usr/bin:/bin',
    candidates: ['/usr/bin/pass', '/bin/pass', '/usr/local/bin/pass'],
    locale: ['C.UTF-8', undefined],
  },
];

describe.each(PROVIDER_PLATFORMS)(
  '$label provider command policy',
  ({ system, path: childPath, candidates: searchOrder, locale }) => {
    it.each([
      {
        label: 'accepts a Homebrew target with mode 0755',
        target: '/opt/homebrew/Cellar/pass/1.0/bin/pass',
        mode: 0o755,
        trusted: true,
      },
      {
        label: 'refuses a Homebrew target with mode 0775',
        target: '/opt/homebrew/Cellar/pass/1.0/bin/pass',
        mode: 0o775,
        trusted: false,
      },
      {
        label: 'refuses a target under /opt/homebrew-other with mode 0755',
        target: '/opt/homebrew-other/bin/pass',
        mode: 0o755,
        trusted: false,
      },
      {
        label: 'accepts a target under /usr/local with mode 0755',
        launcher: '/usr/local/bin/pass',
        target: '/usr/local/libexec/pass',
        mode: 0o755,
        trusted: true,
      },
      {
        label: 'refuses a foreign-owned target with mode 0755',
        launcher: '/usr/local/bin/pass',
        target: '/usr/local/libexec/pass',
        mode: 0o755,
        uid: 1600,
        trusted: false,
      },
      {
        label: 'refuses a writable ancestor',
        launcher: '/usr/local/bin/pass',
        target: '/usr/local/libexec/pass',
        mode: 0o755,
        writableAncestor: '/usr/local/libexec',
        trusted: false,
      },
    ])(
      '$label',
      ({ launcher = '/opt/homebrew/bin/pass', target, mode, uid, writableAncestor, trusted }) => {
        vi.stubEnv('LANG', 'en_US.UTF-8');
        vi.stubEnv('LC_ALL', 'POSIX');
        const account = vi
          .spyOn(platform, 'currentAccount')
          .mockReturnValue({ ...os.userInfo(), uid: 1500 });
        const candidates: Array<string> = [];
        const seen: Array<string> = [];
        const filesystem: ExecutableFilesystem = {
          lstatSync: (path) => {
            seen.push(path);
            if (path.endsWith('/bin/pass') && path !== target) {
              candidates.push(path);
              if (path !== launcher) {
                throw new Error('Missing provider');
              }

              return { mode: constants.S_IFLNK | 0o777, uid: 0, gid: 80 };
            }

            if (path === target) {
              return { mode: constants.S_IFREG | mode, uid: uid ?? 1500, gid: 80 };
            }

            return {
              mode: constants.S_IFDIR | (path === writableAncestor ? 0o775 : 0o755),
              uid: 0,
              gid: 80,
            };
          },
          readlinkSync: () => target,
          accessSync: () => {},
        };
        const runtime = providerRuntime(detectHostTarget(system), filesystem);
        const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
          pid: 0,
          output: [],
          stdout: 'fixture output',
          stderr: '',
          status: 0,
          signal: null,
        });
        try {
          const read = () => runtime.capture({ command: 'pass', args: ['show', '--', 'fixture'] });
          const accepted = trusted && searchOrder.includes(launcher);
          const expected = accepted
            ? searchOrder.slice(0, searchOrder.indexOf(launcher) + 1)
            : searchOrder;
          let output: string | undefined;
          let thrown: unknown;
          try {
            output = read();
          } catch (error) {
            thrown = error;
          }

          expect(output).toBe(accepted ? 'fixture output' : undefined);
          expect(thrown instanceof Error).toBe(!accepted);
          expect(
            accepted ? true : TRUST_MESSAGE.test(thrown instanceof Error ? thrown.message : ''),
          ).toBe(true);
          expect(
            spawn.mock.calls.map(([cmd, args, options]) => ({
              cmd,
              args,
              path: options?.env?.PATH,
            })),
          ).toEqual(
            accepted ? [{ cmd: target, args: ['show', '--', 'fixture'], path: childPath }] : [],
          );
          expect(
            spawn.mock.calls.map(([, , options]) => [options?.env?.LANG, options?.env?.LC_ALL]),
          ).toEqual(accepted ? [locale] : []);
          expect(candidates).toEqual(expected);
          expect(writableAncestor === undefined || seen.includes(writableAncestor)).toBe(true);
        } finally {
          spawn.mockRestore();
          account.mockRestore();
        }
      },
    );
  },
);

describe('HOST_PROVIDER_RUNTIME.capture', () => {
  it('runs a system binary and returns its stdout', () => {
    expect(capture('sh', ['-c', `printf '%s %s\\n' "$1" "$2"`, 'test', 'hello', 'world'])).toBe(
      'hello world\n',
    );
  });

  it('runs the command from the filesystem root', () => {
    expect(capture('sh', ['-c', 'pwd']).trim()).toBe('/');
  });

  it('reports a command that is not installed in a trusted directory', () => {
    expect(() => capture('abx-no-such-provider')).toThrow(TRUST_MESSAGE);
  });

  it('refuses a user-owned executable outside the trusted directories and never runs it', () => {
    const marker = join(directory, 'ran');
    const program = join(directory, 'provider');
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\necho secret\n`);
    chmodSync(program, 0o755);
    expect(() => capture(escaping(program))).toThrow(TRUST_MESSAGE);
    expect(() => HOST_PROVIDER_RUNTIME.prompt({ command: escaping(program), args: [] })).toThrow(
      TRUST_MESSAGE,
    );
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a symlink that leads out of the trusted directories', () => {
    const target = join(directory, 'target');
    writeFileSync(target, '#!/bin/sh\n');
    chmodSync(target, 0o755);
    const link = join(directory, 'link');
    symlinkSync(target, link);
    expect(() => capture(escaping(link))).toThrow(TRUST_MESSAGE);
  });

  it('refuses a directory in place of a binary', () => {
    expect(() => capture(escaping('/usr'))).toThrow(TRUST_MESSAGE);
  });

  it('reports a failing command without its output', () => {
    expect(() => capture('sh', ['-c', 'echo private-output; exit 1'])).toThrow(
      'sh could not complete the secret provider operation.',
    );
  });

  it('treats output beyond the limit as a failure', () => {
    const args = ['-c', 'exec /usr/bin/head -c "$1" /dev/zero', 'test'];
    expect(() => capture('sh', [...args, String(OVERSIZED_OUTPUT_BYTES)])).toThrow(
      'sh could not complete the secret provider operation.',
    );
    expect(capture('sh', [...args, '16'])).toHaveLength(16);
  });

  it.each(PROVIDER_PLATFORMS)(
    'scrubs the $label child environment',
    ({ system, home, path: childPath }) => {
      vi.stubEnv('ABX_PROVIDER_TEST_SECRET', 'leak');
      vi.stubEnv('HOME', '/ambient-home');
      vi.stubEnv('PATH', '/ambient-bin');
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      vi.spyOn(platform, 'currentAccount').mockReturnValue({
        ...os.userInfo(),
        uid: 1500,
        homedir: home,
      });
      const readlink = vi.fn<(operand: string) => string>(() => '/usr/bin');
      const filesystem: ExecutableFilesystem = {
        lstatSync: (path) => {
          if (path === '/bin' && system === 'linux') {
            return { mode: constants.S_IFLNK | 0o777, uid: 0, gid: 0 };
          }

          const mode =
            path === '/usr/bin/env' ? constants.S_IFREG | 0o755 : constants.S_IFDIR | 0o755;
          return { mode, uid: 0, gid: 0 };
        },
        readlinkSync: readlink,
        accessSync: () => {},
      };
      const runtime = providerRuntime(detectHostTarget(system, 'arm64'), filesystem);
      const lines = runtime.capture({ command: 'env', args: [] }).split('\n');
      expect(lines).toContain('PATH=' + childPath);
      expect(lines).toContain('HOME=' + home);
      expect(lines.some((line) => line.startsWith('ABX_PROVIDER_TEST_SECRET='))).toBe(false);
      expect(readlink.mock.calls).toEqual(system === 'linux' ? [['/bin']] : []);
    },
  );

  it('keeps request variables from overriding loader, search or bus settings', () => {
    const output = capture('sh', ['-c', 'exec /usr/bin/env'], {
      PATH: '/tmp/untrusted',
      DBUS_SESSION_BUS_ADDRESS: 'autolaunch:',
      LD_PRELOAD: 'fixture.so',
      ABX_SECRET_0: 'op://fixture/item/field',
    });
    expect(output).not.toContain('/tmp/untrusted');
    expect(output).not.toContain('autolaunch:');
    expect(output).not.toContain('LD_PRELOAD=');
    expect(output).toContain('ABX_SECRET_0=op://fixture/item/field');
  });

  it('adds only the variables the named manager needs, plus explicit request values', () => {
    const previous = process.env.OP_SERVICE_ACCOUNT_TOKEN;
    process.env.OP_SERVICE_ACCOUNT_TOKEN = 'op-token-for-op-only';
    try {
      expect(capture('sh', ['-c', 'exec /usr/bin/env']).split('\n')).not.toContain(
        'OP_SERVICE_ACCOUNT_TOKEN=op-token-for-op-only',
      );
      const lines = capture('sh', ['-c', 'exec /usr/bin/env'], {
        ABX_SECRET_0: 'op://v/i/f',
      }).split('\n');
      expect(lines).toContain('ABX_SECRET_0=op://v/i/f');
    } finally {
      if (previous === undefined) {
        delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
      } else {
        process.env.OP_SERVICE_ACCOUNT_TOKEN = previous;
      }
    }
  });
});

describe('HOST_PROVIDER_RUNTIME.prompt', () => {
  it('succeeds when the command exits cleanly', () => {
    expect(() =>
      HOST_PROVIDER_RUNTIME.prompt({ command: 'sh', args: ['-c', 'exit 0'] }),
    ).not.toThrow();
  });

  it('reports a command that exits with an error', () => {
    expect(() => HOST_PROVIDER_RUNTIME.prompt({ command: 'sh', args: ['-c', 'exit 1'] })).toThrow(
      'sh could not complete the secret provider operation.',
    );
  });

  it('refuses a command that is not installed in a trusted directory', () => {
    expect(() =>
      HOST_PROVIDER_RUNTIME.prompt({ command: 'abx-no-such-provider', args: [] }),
    ).toThrow(TRUST_MESSAGE);
  });
});

const result = (stdout: string) => ({
  pid: 1,
  status: 0,
  stdout,
  stderr: '',
  output: [],
  signal: null,
});

describe('Linux Secret Service', () => {
  const address = 'unix:path=/run/user/1500/bus';
  const fs: ExecutableFilesystem = {
    lstatSync: (path) => ({
      mode:
        path.endsWith('/gdbus') || path.endsWith('/secret-tool')
          ? constants.S_IFREG | 0o755
          : constants.S_IFDIR | 0o755,
      uid: 0,
      gid: 0,
    }),
    accessSync: () => {},
    readlinkSync: () => {
      throw new Error('Unexpected symlink');
    },
  };

  it.each([
    { bus: undefined, owner: '', locked: '', commands: [] },
    { bus: 'autolaunch:', owner: '', locked: '', commands: [] },
    { bus: address + ';autolaunch:', owner: '', locked: '', commands: [] },
    { bus: address, owner: '', locked: '', commands: ['gdbus'] },
    { bus: address, owner: "(':1.7',)", locked: '(<true>,)', commands: ['gdbus', 'gdbus'] },
    {
      bus: address,
      owner: "(':1.7',)",
      locked: '(<false>,)',
      commands: ['gdbus', 'gdbus', 'secret-tool'],
    },
  ])('checks the existing bus and unlocked collection before prompting ($bus, $locked)', (row) => {
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', row.bus);
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReset();
    spawn
      .mockReturnValueOnce(result(row.owner))
      .mockReturnValueOnce(result(row.locked))
      .mockReturnValueOnce(result(''));
    const runtime = providerRuntime(detectHostTarget('linux'), fs);
    const store = () => runtime.prompt({ command: 'secret-tool', args: ['store'] });
    try {
      let message = '';
      try {
        store();
      } catch (error) {
        message = error instanceof Error ? error.message : 'unknown error';
      }

      const expectedMessage =
        row.locked === '(<false>,)'
          ? ''
          : 'An unlocked desktop Secret Service is unavailable. Use --from pass://store/entry or --from sops:///path/to/secrets.enc.json#key.';
      expect(message).toBe(expectedMessage);
      expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual(
        row.commands.map((name) => '/usr/bin/' + name),
      );
      expect(spawn.mock.calls[1]?.[1]?.includes(':1.7') ?? false).toBe(Boolean(row.owner));
      const prompt = spawn.mock.calls.find(([path]) => path === '/usr/bin/secret-tool');
      expect(prompt?.[2]?.stdio).toEqual(
        row.locked === '(<false>,)' ? ['inherit', 'ignore', 'ignore'] : undefined,
      );
      expect(
        spawn.mock.calls.map(([, , options]) => [options?.env?.LANG, options?.env?.LC_ALL]),
      ).toEqual(row.commands.map(() => ['C.UTF-8', undefined]));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
