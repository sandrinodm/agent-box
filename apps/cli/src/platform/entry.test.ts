import { isRecord } from '@agent-box/agent-api';
import { hostStatus, hostTarget } from '@agent-box/host-platform';
import { probeBackend, SUPPORTED_VERSION } from '@agent-box/smolvm';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tty from 'node:tty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import * as commands from '../auth/host-login/command.ts';

vi.mock('node:tty', { spy: true });
vi.mock('../auth/host-login/command.ts', { spy: true });
import { runCli } from '../app.ts';
import { parseJsonOutput } from '../commands/json.fixture.ts';
import { exitStatus } from '../commands/usage-error.ts';
import { LOCK } from '../lock.fixture.ts';
import { fixturePlatform } from './platform.fixture.ts';

const unreachable = (): never => {
  throw new Error('Unexpected access to host services');
};
const noProbes = {
  backend: unreachable,
  executable: unreachable,
  stat: unreachable,
  access: unreachable,
  gitVersion: unreachable,
  osRelease: unreachable,
};
const native = {
  replace: unreachable,
  spawnWorker: unreachable,
  lock: { acquire: unreachable, release: unreachable },
};
let directory: string;
let savedHome: string | undefined;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-host-gate-'));
  savedHome = process.env.ABX_HOME;
  process.env.ABX_HOME = join(directory, 'unused');
});

afterEach(() => {
  if (savedHome === undefined) {
    delete process.env.ABX_HOME;
  } else {
    process.env.ABX_HOME = savedHome;
  }

  vi.restoreAllMocks();
  rmSync(directory, { force: true, recursive: true });
});

describe('command entry host policy', () => {
  describe.each(['arm64', 'x64'])('on Linux %s', (arch) => {
    it.each([
      ['image', 'build'],
      ['shell', 'b7', '--no-tty', '--', 'id'],
    ])('returns 125 for root running %s without opening diagnostic logs', (...args) => {
      const host = fixturePlatform('linux', arch, 0, noProbes);
      let status = 0;
      try {
        runCli(args, { ...native, startDiagnostics: unreachable }, host);
      } catch (error) {
        status = exitStatus(error);
      }

      expect(status).toBe(125);
      expect(readdirSync(directory)).toEqual([]);
    });

    it('logs in and selects a private profile through the Linux client policy', () => {
      const host = fixturePlatform('linux', arch);
      const services = { ...native, lock: LOCK };
      vi.spyOn(tty, 'isatty').mockReturnValue(true);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const login = vi.spyOn(commands.HOST_LOGIN_RUNTIME, 'login').mockImplementation((command) => {
        const profile = command.environment.HOME!;
        expect(command.target).toEqual(hostTarget(host.host));
        expect(profile.startsWith(process.env.ABX_HOME + '/profiles/host/pi/.login-')).toBe(true);
        writeFileSync(
          join(profile, 'auth.json'),
          JSON.stringify({
            openai: {
              type: 'oauth',
              access: 'synthetic-access',
              refresh: 'synthetic-refresh',
              clientId: 'synthetic-id',
              expires: Date.now() + 60_000,
              scopes: ['chatgpt.tokens.use.direct'],
            },
          }),
          { mode: 0o600 },
        );
      });
      const install = vi.spyOn(commands, 'installedClient').mockReturnValue('/usr/bin/pi');
      const args = ['pi', '--mode', 'chatgpt', '--profile', 'work'];
      expect(runCli(['auth', 'login', ...args], services, host)).toBe(0);
      expect(runCli(['auth', 'set', ...args], services, host)).toBe(0);
      expect(login).toHaveBeenCalledOnce();
      expect(install).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'pi', target: hostTarget(host.host) }),
      );
    });

    it('reaches backend preflight for host login verification, launch, refresh and renewal', () => {
      const host = fixturePlatform('linux', arch, 1500, {
        backend: () => ({
          binary: null,
          version: null,
          supported: false,
          error: 'Missing test backend',
        }),
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['auth', 'verify', 'pi'],
        ['auth', 'refresh', 'box'],
        ['auth', 'refresh', 'box', 'pi'],
        ['--no-git', 'run', 'pi', '--auth-profile', 'work', '--no-tty', '--', 'task'],
        ['_renew-box', 'work', 'box', 'id'],
      ]) {
        expect(() => runCli(args, native, host)).toThrow(
          expect.objectContaining({ code: 'host-dependency-missing' }),
        );
      }

      expect(readdirSync(directory)).toEqual([]);
    });

    it('saves and reports an explicit provider reference', () => {
      const host = fixturePlatform('linux', arch, 1500, noProbes);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(
        runCli(
          [
            'auth',
            'set',
            'claude',
            '--provider',
            'anthropic',
            '--mode',
            'api-key',
            '--from',
            'pass://abx-b7',
          ],
          { ...native, lock: LOCK },
          host,
        ),
      ).toBe(0);
      expect(runCli(['auth', 'status', 'claude', '--json'], native, host)).toBe(0);
      expect(parseJsonOutput(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        agents: [
          {
            name: 'claude',
            configured: {
              provider: 'anthropic',
              mode: 'api-key',
              access: 'masked',
              profile: null,
            },
          },
        ],
      });
    });
  });

  it('opens the backend selected by a single preflight probe', () => {
    const binary = join(directory, 'smolvm');
    writeFileSync(
      binary,
      [
        '#!/bin/sh',
        'echo "$1" >> "$0.calls"',
        `if [ "$1" = --version ]; then echo "${SUPPORTED_VERSION}"; else echo "[]"; fi`,
      ].join('\n'),
      { mode: 0o700 },
    );
    const platform = fixturePlatform('darwin', 'arm64', 501, { backend: probeBackend });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('ABX_SMOLVM', binary);
    vi.stubEnv('ABX_SMOLVM_STATE_DIR', join(directory, 'state'));
    try {
      expect(runCli(['ls', '--all', '--json'], native, platform)).toBe(0);
      expect(readFileSync(binary + '.calls', 'utf8')).toBe('--version\nmachine\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['missing', 'wrong version', 'relative state'])(
    'refuses %s before creating host state',
    (failure) => {
      const binary = join(directory, 'smolvm');
      const state = join(directory, 'state');
      vi.stubEnv('ABX_SMOLVM', binary);
      vi.stubEnv('ABX_SMOLVM_STATE_DIR', failure === 'relative state' ? 'relative' : state);
      try {
        if (failure !== 'missing') {
          writeFileSync(binary, '#!/bin/sh\necho called >> "$0.calls"\necho smolvm 0.1.0\n', {
            mode: 0o700,
          });
        }

        const platform = fixturePlatform('darwin', 'arm64', 501, { backend: probeBackend });
        const code =
          failure === 'relative state' ? 'backend-unsupported' : 'host-dependency-missing';
        expect(() => runCli(['ls', '--all'], native, platform)).toThrow(
          expect.objectContaining({ code }),
        );
        const entries = readdirSync(directory);
        expect(entries).not.toContain('unused');
        expect(entries).not.toContain('state');
        expect(entries.includes('smolvm.calls')).toBe(failure === 'wrong version');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('leaves the scratch workspace and its state home untouched on dependency refusal', () => {
    const platform = fixturePlatform('darwin', 'arm64', 501, { executable: () => false });
    const previous = process.cwd();
    try {
      expect(() =>
        runCli(['-C', directory, '--no-git', 'shell', '--', 'true'], native, platform),
      ).toThrow(expect.objectContaining({ code: 'host-dependency-missing' }));
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      process.chdir(previous);
    }
  });

  it.each([0, undefined])('limits a supported x64 with effective UID %j to diagnostics', (euid) => {
    const host = fixturePlatform('linux', 'x64', 1500, { backend: unreachable });
    host.euid = euid;
    host.host = hostStatus(host.host, euid);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => runCli(['image', 'build'], native, host)).toThrow(
      expect.objectContaining({ code: 'host-unsupported' }),
    );
    expect(runCli(['--no-git', 'status', '--json'], native, host)).toBe(0);
    expect(parseJsonOutput(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      host: { support: 'refuse' },
      backend: { error: euid === 0 ? 'not probed as root' : 'effective user ID unknown' },
    });
    expect(warn).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('limits Linux root to diagnostics', () => {
    const host = fixturePlatform('linux', 'arm64', 0, { backend: unreachable });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['auth', 'set', 'claude'],
      ['auth', 'status'],
      ['workspace', 'new'],
      ['image'],
      ['shell'],
      ['_renew-box', 'w', 'b', 'i'],
    ]) {
      expect(() => runCli(args, native, host)).toThrow(
        expect.objectContaining({
          code: 'host-unsupported',
          message: expect.stringContaining('root'),
        }),
      );
    }

    for (const args of [
      ['help'],
      ['--agent-mode'],
      ['--version'],
      ['-V'],
      ['--no-git', 'status', '--json'],
    ]) {
      expect(runCli(args, native, host)).toBe(0);
    }

    const status = parseJsonOutput(String(log.mock.calls.at(-1)?.[0]));
    expect(status).toMatchObject({
      host: {
        warning: expect.stringContaining('root'),
        support: 'refuse',
      },
      next: [],
      requirements: expect.arrayContaining([
        expect.objectContaining({ name: 'smolvm', ok: false, detail: 'not probed as root' }),
      ]),
    });
    expect(warn).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('refuses unknown Linux CPUs', () => {
    const host = fixturePlatform('linux', 'riscv64', 1500, noProbes);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [['shell'], ['workspace', 'new'], ['auth', 'set', 'codex']]) {
      expect(() => runCli(args, native, host)).toThrow(
        expect.objectContaining({
          code: 'host-unsupported',
          message: expect.stringContaining('matching guest image'),
        }),
      );
    }

    expect(warn).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  });

  it.each(['arm64', 'x64'])(
    'reports Linux %s as supported and checks dependencies before writes',
    (arch) => {
      const platform = fixturePlatform('linux', arch, 1500, {
        executable: (path) => !path.endsWith('/sqlite3'),
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(runCli(['--no-git', 'status', '--json'], native, platform)).toBe(0);
      const status = parseJsonOutput(String(log.mock.calls[0]?.[0]));
      expect(status).toMatchObject({
        host: { support: 'supported', warning: null },
        requirements: expect.arrayContaining([
          {
            name: 'sqlite3',
            ok: false,
            required: true,
            detail: expect.stringContaining('/usr/bin/sqlite3'),
            hint: 'Install the SQLite CLI at /usr/bin/sqlite3: sudo apt install sqlite3',
          },
        ]),
      });
      if (!isRecord(status) || !Array.isArray(status.next)) {
        throw new Error('Expected status JSON object with a next array.');
      }

      expect(status.next[0]).toMatchObject({
        argv: ['sudo', 'apt', 'install', 'sqlite3'],
        needsTerminal: true,
      });
      expect(() => runCli(['image', 'build'], native, platform)).toThrow(
        expect.objectContaining({ code: 'host-dependency-missing' }),
      );
      expect(warn).not.toHaveBeenCalled();
      expect(readdirSync(directory)).toEqual([]);
    },
  );
});
