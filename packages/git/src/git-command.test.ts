import * as childProcess from 'node:child_process';
import { expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });

import { gitResult } from './git-command.ts';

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
