import { CliError } from './output/cli-error.ts';

/**
 * Host-owned file lock primitives. Acquiring a lock returns its open descriptor.
 */
export type Lock = {
  /**
   * Acquires an exclusive lock on `path`, returning an open file descriptor or a negative errno on
   * contention.
   */
  acquire: (path: string) => number;

  /**
   * Releases and closes a lock descriptor previously returned by `acquire`.
   */
  release: (descriptor: number) => void;
};

/**
 * Keep a stable companion inode locked for the duration of each Linux operation. If the ordinary
 * lock entry is replaced, contenders still meet at its companion. Both opens use the native
 * descriptor checks, and process exit releases both flocks.
 */
export function hostFileLocks(native: Lock, os = process.platform): Lock {
  if (os !== 'linux') {
    return native;
  }

  const companions = new Map<number, number>();
  return {
    acquire: (path) => {
      const guard = native.acquire(path + '.guard');
      if (guard < 0) {
        return guard;
      }

      let fd: number;
      try {
        fd = native.acquire(path);
      } catch (error) {
        native.release(guard);
        throw error;
      }

      if (fd < 0) {
        native.release(guard);
        return fd;
      }

      companions.set(fd, guard);
      return fd;
    },
    release: (fd) => {
      const guard = companions.get(fd);
      companions.delete(fd);
      try {
        native.release(fd);
      } finally {
        if (guard !== undefined) {
          native.release(guard);
        }
      }
    },
  };
}

/**
 * Holds an exclusive lock while running a synchronous operation, releasing it on failure.
 */
export const withLock = <T>(lock: Lock, path: string, action: () => T): T => {
  const descriptor = lock.acquire(path);
  if (descriptor < 0) {
    throw new CliError(
      'lock-busy',
      `Could not lock "${path}" (errno ${-descriptor}). Retry when the lock is free.`,
    );
  }

  try {
    return action();
  } finally {
    lock.release(descriptor);
  }
};
