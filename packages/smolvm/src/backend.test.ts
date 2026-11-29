import type { SpawnSyncReturns } from 'node:child_process';

import * as platform from '@agent-box/host-platform';
import { detectHostTarget, linuxMountType } from '@agent-box/host-platform';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('./linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs', { spy: true });
vi.mock('@agent-box/host-platform', { spy: true });
import * as fs from 'node:fs';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { machineArgs, openBackend, probeBackend, run, SUPPORTED_VERSION } from './backend.ts';
import { resolveHostLayout } from './host-layout.ts';
import { openMachine } from './machine.ts';

const { lstatSync: realLstat } = await vi.importActual<typeof fs>('node:fs');

const DARWIN = detectHostTarget('darwin', 'arm64');
const DARWIN_HOME = '/Users/fixture';
const DARWIN_STATE = '/Volumes/fixture/state';
const DARWIN_PATH =
  '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/opt/homebrew/opt/e2fsprogs/sbin:/usr/local/bin';

let directory: string;
let saved: string | undefined;
let savedState: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-probe-'));
  saved = process.env.ABX_SMOLVM;
  savedState = process.env.ABX_SMOLVM_STATE_DIR;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) {
    delete process.env.ABX_SMOLVM;
  } else {
    process.env.ABX_SMOLVM = saved;
  }

  if (savedState === undefined) {
    delete process.env.ABX_SMOLVM_STATE_DIR;
  } else {
    process.env.ABX_SMOLVM_STATE_DIR = savedState;
  }

  rmSync(directory, { recursive: true, force: true });
});

const BACKEND_FIXTURES = [
  {
    label: 'Darwin',
    target: DARWIN,
    home: DARWIN_HOME,
    state: DARWIN_STATE,
    path: DARWIN_PATH,
    override: '/Volumes/fixture/bin/smolvm',
    candidates: [
      '/Users/fixture/.local/bin/smolvm',
      '/opt/homebrew/bin/smolvm',
      '/usr/local/bin/smolvm',
    ],
  },
  {
    label: 'Linux',
    target: detectHostTarget('linux', 'x64'),
    home: '/home/fixture',
    state: '/fixture/state',
    path: '/usr/bin:/bin:/usr/sbin:/sbin',
    override: '/fixture/bin/smolvm',
    candidates: ['/home/fixture/.local/bin/smolvm', '/usr/local/bin/smolvm', '/opt/smolvm/smolvm'],
  },
];

describe.each(BACKEND_FIXTURES)(
  '$label backend defaults',
  ({ target, home, state, path: childPath, override, candidates }) => {
    it.each([
      { label: 'searches the default locations in order', candidates, override: undefined },
      { label: 'uses only the absolute override', candidates: [override], override },
    ])('$label and passes the same scrubbed environment to probe and open', (fixture) => {
      if (fixture.override === undefined) {
        delete process.env.ABX_SMOLVM;
      } else {
        process.env.ABX_SMOLVM = fixture.override;
      }

      process.env.ABX_SMOLVM_STATE_DIR = state;
      const binary = fixture.candidates.at(-1);
      if (binary === undefined) {
        throw new Error('Expected a candidate in the fixture');
      }

      const attempts = fixture.candidates.map<Parameters<typeof fs.accessSync>>((path) => [
        path,
        fs.constants.X_OK,
      ]);
      const account = vi
        .spyOn(platform, 'currentAccount')
        .mockReturnValue({ ...os.userInfo(), homedir: home });
      const access = vi.spyOn(fs, 'accessSync').mockImplementation((path) => {
        if (path !== binary) {
          throw new Error('Fixture binary is absent');
        }
      });
      const statResult = fs.lstatSync(directory);
      const stat = vi.spyOn(fs, 'lstatSync').mockImplementation((path, options) => {
        if (
          options?.throwIfNoEntry === false &&
          fixture.candidates.some((entry) => entry === path)
        ) {
          return path === binary ? statResult : undefined;
        }

        return realLstat(path, options);
      });
      const isDarwin = target.os === 'darwin';
      const expectedAccess = isDarwin ? attempts : [];
      const expectedStat = isDarwin
        ? []
        : fixture.candidates.map((path) => [path, { throwIfNoEntry: false }]);
      const assertLookup = () => {
        expect(access.mock.calls).toEqual(expectedAccess);
        expect(
          stat.mock.calls.filter(([path]) => fixture.candidates.some((entry) => entry === path)),
        ).toEqual(expectedStat);
        access.mockClear();
        stat.mockClear();
      };
      const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
        pid: 0,
        output: [],
        stdout: SUPPORTED_VERSION,
        stderr: '',
        status: 0,
        signal: null,
      });
      try {
        expect(probeBackend(target)).toMatchObject({ binary, supported: true });
        assertLookup();

        const backend = openBackend(target);
        assertLookup();
        expect(backend.stateDir).toBe(state);
        run(backend, machineArgs(backend, 'ls', ['--json']));

        const env = { HOME: home, PATH: childPath, LANG: 'C.UTF-8' };
        expect(spawn.mock.calls).toEqual([
          [binary, ['--version'], expect.objectContaining({ env, cwd: '/', timeout: 10_000 })],
          [binary, ['--version'], expect.objectContaining({ env, cwd: '/', timeout: 300_000 })],
          [
            binary,
            ['machine', 'ls', '--state-dir', state, '--json'],
            expect.objectContaining({ env, cwd: '/' }),
          ],
        ]);
      } finally {
        spawn.mockRestore();
        stat.mockRestore();
        access.mockRestore();
        account.mockRestore();
      }
    });

    it('rejects relative state in probe and open before any spawn', () => {
      fakeSmolvm(SUPPORTED_VERSION);
      process.env.ABX_SMOLVM_STATE_DIR = 'relative';
      const spawn = vi.spyOn(childProcess, 'spawnSync');
      const message = 'ABX_SMOLVM_STATE_DIR must be an absolute path.';
      expect(probeBackend(target)).toMatchObject({
        binary: null,
        version: null,
        supported: false,
        error: message,
      });
      expect(() => openBackend(target)).toThrow(message);
      expect(spawn).not.toHaveBeenCalled();
    });
  },
);

/**
 * Points ABX_SMOLVM at a script that prints a version.
 */
const fakeSmolvm = (version: string): string => {
  const path = join(directory, 'smolvm');
  writeFileSync(path, `#!/bin/sh\necho '${version}'\n`);
  chmodSync(path, 0o755);
  process.env.ABX_SMOLVM = path;
  return path;
};

describe('probeBackend', () => {
  it('refuses the effective Linux state mount before probing or creating it', () => {
    const parent = realpathSync(directory);
    const root = join(parent, 'state');
    process.env.ABX_SMOLVM_STATE_DIR = root;
    const type = vi.mocked(linuxMountType).mockReturnValueOnce('cifs');
    expect(probeBackend(detectHostTarget('linux', 'x64'))).toMatchObject({
      supported: false,
      invalidConfiguration: true,
      error: expect.stringContaining('Found cifs at ' + parent),
    });
    expect(type).toHaveBeenCalledWith(parent);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('reports the supported version', () => {
    const binary = fakeSmolvm(SUPPORTED_VERSION);
    expect(probeBackend()).toMatchObject({ binary, version: SUPPORTED_VERSION, supported: true });
  });

  it('reports another version as unsupported without throwing', () => {
    const binary = fakeSmolvm('smolvm 0.1.0');
    expect(probeBackend()).toEqual({
      binary,
      version: 'smolvm 0.1.0',
      supported: false,
      error: `Expected ${SUPPORTED_VERSION}. Found smolvm 0.1.0.`,
    });
  });

  it('reports a missing binary without throwing', () => {
    process.env.ABX_SMOLVM = join(directory, 'missing');
    expect(probeBackend()).toMatchObject({ binary: null, version: null, supported: false });
  });
});

describe('buffered machine commands', () => {
  const result = { pid: 42, output: [], stdout: '', stderr: '', status: 0, signal: null };

  it('overrides only the host timeout for the command that requests it', () => {
    const binary = join(directory, 'smolvm');
    const backend = { ...resolveHostLayout(DARWIN, directory, directory), binary };
    const machine = openMachine(backend, 'abx-test');
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue(result);

    machine.exec(['true']);
    machine.exec(['install'], {
      stdin: 'guest input',
      host: { timeoutMs: 600_000, action: 'install the pinned test package' },
    });
    machine.exec(['verify']);

    const prefix = ['machine', 'exec', '--state-dir', directory, '--name', 'abx-test', '--user'];
    const limits = { maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL' };
    expect(spawn.mock.calls).toEqual([
      [
        binary,
        [...prefix, '1000:1000', '--', 'true'],
        expect.objectContaining({ ...limits, timeout: 300_000 }),
      ],
      [
        binary,
        [...prefix, '1000:1000', '-i', '--', 'install'],
        expect.objectContaining({ ...limits, timeout: 600_000, input: 'guest input' }),
      ],
      [
        binary,
        [...prefix, '1000:1000', '--', 'verify'],
        expect.objectContaining({ ...limits, timeout: 300_000 }),
      ],
    ]);
  });

  it.each([
    {
      label: 'a timeout',
      status: null,
      pid: 42,
      signal: 'SIGKILL',
      code: 'ETIMEDOUT',
      message: 'smolvm timed out after 600 seconds.',
    },
    {
      label: 'an output overflow with a successful exit status',
      status: 0,
      pid: 42,
      signal: null,
      code: 'ENOBUFS',
      message: 'smolvm exceeded its 2 MiB output limit.',
    },
    {
      label: 'a missing executable',
      status: null,
      pid: 0,
      signal: null,
      code: 'ENOENT',
      message: 'smolvm could not start.',
    },
    {
      label: 'a terminated process',
      status: null,
      pid: 42,
      signal: 'SIGTERM',
      code: undefined,
      message: 'smolvm was terminated by SIGTERM.',
    },
  ] as const)('describes $label without including launch or guest details', (fixture) => {
    const binary = join(directory, 'smolvm');
    const backend = { ...resolveHostLayout(DARWIN, directory, directory), binary };
    const machine = openMachine(backend, 'abx-test');
    const { status, pid, signal, code, message } = fixture;
    const error =
      code === undefined
        ? undefined
        : Object.assign(new Error('private runtime details'), {
            code,
            spawnargs: ['private argv'],
          });
    const outcome: SpawnSyncReturns<string> = {
      ...result,
      status,
      pid,
      signal,
      stdout: 'private stdout',
      stderr: 'private stderr',
    };
    if (error !== undefined) {
      outcome.error = error;
    }

    vi.spyOn(childProcess, 'spawnSync').mockReturnValue(outcome);

    const action = 'install the pinned test package';
    expect(() =>
      machine.exec(['private argv'], {
        env: { PRIVATE_VALUE: 'private env' },
        host: { timeoutMs: 600_000, action },
      }),
    ).toThrow(
      expect.objectContaining({ message: `Could not ${action}. ${message}`, cause: error }),
    );
  });
});
