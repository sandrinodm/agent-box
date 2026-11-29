import { describe, expect, it } from 'vite-plus/test';

import { hostFileLocks } from './lock.ts';

describe('Linux host file locks', () => {
  it('holds the companion across replacement, allows other keys and releases on failed open', () => {
    const paths = new Map<string, number>();
    const held = new Set<number>();
    let inode = 0;
    const lock = hostFileLocks(
      {
        acquire: (path) => {
          if (path === 'unsafe.lock') {
            return -13;
          }

          const id = paths.get(path) ?? ++inode;
          paths.set(path, id);
          if (held.has(id)) {
            return -11;
          }

          held.add(id);
          return id;
        },
        release: (fd) => {
          held.delete(fd);
        },
      },
      'linux',
    );
    const first = lock.acquire('box.lock');
    expect(first).toBeGreaterThan(0);
    paths.delete('box.lock');
    expect(lock.acquire('box.lock')).toBe(-11);
    const other = lock.acquire('other.lock');
    expect(other).toBeGreaterThan(0);
    lock.release(other);
    lock.release(first);
    const retry = lock.acquire('box.lock');
    expect(retry).toBeGreaterThan(first);
    lock.release(retry);
    expect(lock.acquire('unsafe.lock')).toBe(-13);
    expect(held.size).toBe(0);
  });
});
