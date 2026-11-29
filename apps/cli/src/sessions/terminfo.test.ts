import type { Vm } from '@agent-box/smolvm';

import * as childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });

import { ensureTerminfo } from './terminfo.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Darwin and Linux terminfo lookup', () => {
  const term = 'xterm-abx-fixture';
  const source = 'fixture terminfo source\n';
  const guestLookup = ['guest', 'infocmp', '-x', term];
  const systemLookup = ['/usr/bin/infocmp', '-x', term];
  const ghosttyLookup = [
    '/usr/bin/infocmp',
    '-x',
    '-A',
    '/Applications/Ghostty.app/Contents/Resources/terminfo',
    term,
  ];
  const guestInstall = ['guest', 'tic', '-x', '-'];
  const spawnErrors = new Map([
    ['oversize', 'ENOBUFS'],
    ['timeout', 'ETIMEDOUT'],
  ]);
  const host: {
    spawnSync: (
      binary: string,
      args: ReadonlyArray<string>,
      options: childProcess.SpawnSyncOptionsWithStringEncoding,
    ) => childProcess.SpawnSyncReturns<string>;
  } = childProcess;

  it.each([
    { os: 'darwin', location: 'guest', calls: [guestLookup] },
    {
      os: 'darwin',
      location: 'system',
      calls: [guestLookup, systemLookup, guestInstall, guestLookup],
    },
    {
      os: 'darwin',
      location: 'Ghostty',
      calls: [guestLookup, systemLookup, ghosttyLookup, guestInstall, guestLookup],
    },
    { os: 'darwin', location: 'missing', calls: [guestLookup, systemLookup, ghosttyLookup] },
    { os: 'linux', location: 'guest', calls: [guestLookup] },
    {
      os: 'linux',
      location: 'system',
      calls: [guestLookup, systemLookup, guestInstall, guestLookup],
    },
    { os: 'linux', location: 'missing', calls: [guestLookup, systemLookup] },
    { os: 'linux', location: 'oversize', calls: [guestLookup, systemLookup] },
    { os: 'linux', location: 'timeout', calls: [guestLookup, systemLookup] },
    {
      os: 'linux',
      location: 'unresolved after import',
      calls: [guestLookup, systemLookup, guestInstall, guestLookup],
    },
  ])('$os looks up a $location entry in order', ({ os, location, calls }) => {
    const seen: Array<Array<string>> = [];
    const imports: Array<unknown> = [];
    let installed = false;
    const vm: Vm = {
      exec: (args, options) => {
        seen.push(['guest', ...args]);
        if (args[0] === 'tic') {
          imports.push(options);
          installed = true;
          return { code: 0, stdout: '', stderr: '' };
        }

        const available =
          location === 'guest' || (installed && location !== 'unresolved after import');
        return { code: available ? 0 : 1, stdout: '', stderr: '' };
      },
      invocation: unused,
      start: unused,
      stop: unused,
      copyTo: unused,
      copyFrom: unused,
      refreshCredential: unused,
      removeCredential: unused,
    };
    vi.stubEnv('TERM', term);
    vi.stubEnv('TERMINFO', '/tmp/untrusted');
    vi.stubEnv('TERMINFO_DIRS', '/tmp/untrusted');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spawn = vi.spyOn(host, 'spawnSync').mockImplementation((binary, flags) => {
      seen.push([binary, ...flags]);
      const available = flags.includes('-A')
        ? location === 'Ghostty'
        : location === 'system' || location === 'unresolved after import';
      const error = spawnErrors.get(location);
      const result: childProcess.SpawnSyncReturns<string> = {
        pid: 0,
        output: [],
        stdout: available || error ? source : '',
        stderr: '',
        status: available || error ? 0 : 1,
        signal: null,
      };
      if (error) {
        result.error = Object.assign(new Error(error), { code: error });
      }

      return result;
    });
    const available = ['guest', 'system', 'Ghostty'].includes(location);
    expect(ensureTerminfo(vm, os)).toBe(available ? term : 'xterm-256color');
    expect(seen).toEqual(calls);
    expect(imports).toEqual(calls.includes(guestInstall) ? [{ stdin: source, user: '0:0' }] : []);
    expect(spawn.mock.calls.map(([, , options]) => options)).toEqual(
      calls
        .filter(([binary]) => binary === '/usr/bin/infocmp')
        .map(() => ({
          cwd: '/',
          env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
          encoding: 'utf8',
          timeout: 3000,
          maxBuffer: 65_536,
          stdio: ['ignore', 'pipe', 'ignore'],
        })),
    );
  });
});

const unused = (): never => {
  throw new Error('Unexpected fixture operation');
};
