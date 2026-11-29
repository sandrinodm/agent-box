import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs', { spy: true });

import { git, gitFailure, gitResult } from './git-command.ts';

it('runs absolute system Git under a system timeout with a restricted PATH', () => {
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
    pid: 0,
    output: [],
    stdout: 'fixture output',
    stderr: '',
    status: 0,
    signal: null,
  });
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
    expect(options).toMatchObject({ env: { PATH: '/usr/bin:/bin' } });
  } finally {
    spawn.mockRestore();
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
  try {
    expect(() => git({ cwd: '/fixture/repo' }, ['rev-parse'])).toThrow(
      'Git rev-parse failed: the system timeout utility at /usr/bin/timeout was not found. On macOS, abx requires macOS 26 or later.',
    );
    expect(exists).toHaveBeenCalledWith('/usr/bin/timeout');
    exists.mockReturnValue(true);
    expect(gitFailure('rev-parse', null).message).toBe(
      'Git rev-parse failed (process limit or unavailable Git).',
    );
    expect(gitFailure('rev-parse', 128).message).toBe('Git rev-parse failed (exit 128).');
  } finally {
    spawn.mockRestore();
    exists.mockRestore();
  }
});
