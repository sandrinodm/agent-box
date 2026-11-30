import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs', { spy: true });
// Executable validation depends on the real host filesystem, which these platform cases fake.
vi.mock('@agent-box/host-platform', () => ({ systemToolPath: (path: string) => path }));

import { git, gitFailure, gitResult, runGitScript } from './git-command.ts';

const spawnOk = () =>
  vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
    pid: 0,
    output: [],
    stdout: 'fixture output',
    stderr: '',
    status: 0,
    signal: null,
  });

it('runs absolute system Git under a system timeout with a restricted PATH on Linux', () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const spawn = spawnOk();
  try {
    expect(gitResult({ cwd: '/fixture/repo' }, ['status'])).toEqual({
      code: 0,
      text: 'fixture output',
      stderr: '',
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBe('/usr/bin/timeout');
    expect(args?.slice(0, 4)).toEqual(['-k', '2', '60', '/usr/bin/git']);
    expect(options).toMatchObject({
      env: { PATH: '/usr/bin:/bin' },
      timeout: 65_000,
      killSignal: 'SIGKILL',
    });
  } finally {
    spawn.mockRestore();
    platform.mockRestore();
  }
});

it('runs absolute system Git under a system timeout on macOS when it exists', () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  const spawn = spawnOk();
  try {
    expect(gitResult({ cwd: '/fixture/repo' }, ['status']).code).toBe(0);
    const [command, args, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBe('/usr/bin/timeout');
    expect(args?.slice(0, 4)).toEqual(['-k', '2', '60', '/usr/bin/git']);
    expect(options).toMatchObject({ env: { PATH: '/usr/bin:/bin' }, timeout: 65_000 });
    expect(exists).toHaveBeenCalledWith('/usr/bin/timeout');
  } finally {
    spawn.mockRestore();
    exists.mockRestore();
    platform.mockRestore();
  }
});

it('runs absolute system Git directly with the same limits on macOS without timeout', () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
  const spawn = spawnOk();
  try {
    expect(gitResult({ cwd: '/fixture/repo', gitDir: '/fixture/git' }, ['status'])).toEqual({
      code: 0,
      text: 'fixture output',
      stderr: '',
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBe('/usr/bin/git');
    expect(args).toContain('--git-dir=/fixture/git');
    expect(args?.at(-1)).toBe('status');
    expect(args).not.toContain('/usr/bin/timeout');
    expect(args).not.toContain('-k');
    expect(options).toMatchObject({
      cwd: '/fixture/repo',
      env: { PATH: '/usr/bin:/bin' },
      timeout: 65_000,
      killSignal: 'SIGKILL',
    });
  } finally {
    spawn.mockRestore();
    exists.mockRestore();
    platform.mockRestore();
  }
});

it('runs Git scripts under timeout on Linux and macOS with it, directly through sh without', () => {
  const spawn = spawnOk();
  const platform = vi.spyOn(process, 'platform', 'get');
  const exists = vi.spyOn(fs, 'existsSync');
  try {
    platform.mockReturnValue('linux');
    expect(runGitScript('exit 0', ['one'], '/fixture/repo')).toBe(0);
    platform.mockReturnValue('darwin');
    exists.mockReturnValue(true);
    expect(runGitScript('exit 0', ['one'], '/fixture/repo')).toBe(0);
    exists.mockReturnValue(false);
    expect(runGitScript('exit 0', ['one'], '/fixture/repo', { ABX_FIXTURE: '1' })).toBe(0);
    const [linux, macWith, macWithout] = spawn.mock.calls;
    const wrapped = ['-k', '2', '60', '/bin/sh', '-c', 'exit 0', 'abx', 'one'];
    expect(linux?.[0]).toBe('/usr/bin/timeout');
    expect(linux?.[1]).toEqual(wrapped);
    expect(macWith?.[0]).toBe('/usr/bin/timeout');
    expect(macWith?.[1]).toEqual(wrapped);
    expect(macWithout?.[0]).toBe('/bin/sh');
    expect(macWithout?.[1]).toEqual(['-c', 'exit 0', 'abx', 'one']);
    expect(macWithout?.[2]).toMatchObject({
      cwd: '/fixture/repo',
      env: { PATH: '/usr/bin:/bin', ABX_FIXTURE: '1' },
      timeout: 65_000,
      killSignal: 'SIGKILL',
    });
  } finally {
    spawn.mockRestore();
    exists.mockRestore();
    platform.mockRestore();
  }
});

it('reports a missing system timeout binary distinctly without surfacing Git output', () => {
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
    pid: 0,
    output: [],
    stdout: '',
    stderr: '',
    status: null,
    signal: null,
    error: Object.assign(new Error('spawnSync /usr/bin/timeout ENOENT'), { code: 'ENOENT' }),
  });
  const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  try {
    expect(() => git({ cwd: '/fixture/repo' }, ['rev-parse'])).toThrow(
      'Git rev-parse failed: the system timeout utility at /usr/bin/timeout was not found.',
    );
    expect(exists).toHaveBeenCalledWith('/usr/bin/timeout');
    exists.mockReturnValue(true);
    expect(gitFailure('rev-parse', null).message).toBe(
      'Git rev-parse failed (process limit or unavailable Git).',
    );
    expect(gitFailure('rev-parse', 128).message).toBe('Git rev-parse failed (exit 128).');
    exists.mockReturnValue(false);
    platform.mockReturnValue('darwin');
    expect(gitFailure('rev-parse', null).message).toBe(
      'Git rev-parse failed (process limit or unavailable Git).',
    );
  } finally {
    spawn.mockRestore();
    exists.mockRestore();
    platform.mockRestore();
  }
});
