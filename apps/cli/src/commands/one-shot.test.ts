import { describe, expect, it } from 'vite-plus/test';

import { isOneShotLaunch } from './one-shot.ts';

const TERMINAL = () => true;
const NO_TERMINAL = () => false;

describe('isOneShotLaunch', () => {
  it('treats a shell with a guest command as one-shot even on a terminal', () => {
    expect(isOneShotLaunch(['shell', 't1', '--', 'true'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['shell', 't1', '--bogus', '--', 'true'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['-C', 'dir', '--no-git', 'shell', '--', 'ls'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['shell', 't1', '--'], TERMINAL)).toBe(false);
    expect(isOneShotLaunch(['shell', 't1'], TERMINAL)).toBe(false);
  });

  it('keeps an agent with guest arguments attached on a terminal', () => {
    expect(isOneShotLaunch(['claude', 't1', '--', '-p', 'task'], TERMINAL)).toBe(false);
    expect(isOneShotLaunch(['run', 'codex', 't1'], TERMINAL)).toBe(false);
  });

  it('treats --no-tty before the separator as one-shot for any launch', () => {
    expect(isOneShotLaunch(['claude', 't1', '--no-tty', '--', '-p', 'x'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['run', 'claude', '--no-tty'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['shell', '--no-tty'], TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['claude', 't1', '--', '--no-tty'], TERMINAL)).toBe(false);
  });

  it('treats every launch without a terminal as one-shot', () => {
    expect(isOneShotLaunch(['claude'], NO_TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['run'], NO_TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['shell'], NO_TERMINAL)).toBe(true);
    expect(isOneShotLaunch(['-C', 'shell', 'claude'], NO_TERMINAL)).toBe(true);
  });

  it('never applies to other commands, including a command named after -C', () => {
    expect(isOneShotLaunch(['ls'], NO_TERMINAL)).toBe(false);
    expect(isOneShotLaunch(['rm', 'shell', '--no-tty'], NO_TERMINAL)).toBe(false);
    expect(isOneShotLaunch(['-C', 'shell', 'ls'], NO_TERMINAL)).toBe(false);
    expect(isOneShotLaunch(['--', 'shell'], NO_TERMINAL)).toBe(false);
    expect(isOneShotLaunch([], NO_TERMINAL)).toBe(false);
  });
});
