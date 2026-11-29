import { spawn } from 'node:child_process';
import { closeSync, constants, fchmodSync, openSync, rmSync, writeSync } from 'node:fs';

import type { GitPackPayload } from '../types.ts';

/**
 * Owner-only file permissions applied to every packed guest Git bundle.
 */
const PRIVATE_FILE_MODE = 0o600;

/**
 * Packs commits between `payload.base` and `payload.ref` into an exclusively created bundle file at
 * `payload.output` while enforcing an exact byte ceiling of `payload.maxBytes`.
 *
 * Rejects and removes `payload.output` if the file already exists, the stream exceeds
 * `payload.maxBytes`, or `git bundle create` exits unsuccessfully.
 */
export function gitPack(payload: GitPackPayload): Promise<void> {
  if (!Number.isInteger(payload.maxBytes) || payload.maxBytes <= 0) {
    return Promise.reject(new Error('Git bundle maxBytes must be a positive integer'));
  }

  const fd = openSync(
    payload.output,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    PRIVATE_FILE_MODE,
  );
  let fdClosed = false;
  /**
   * Closes the output file descriptor once if it has not been closed yet.
   */
  function closeFd(): void {
    if (!fdClosed) {
      fdClosed = true;
      closeSync(fd);
    }
  }

  /**
   * Closes the output file descriptor and removes any partial bundle file.
   */
  function cleanupOutput(): void {
    closeFd();
    rmSync(payload.output, { force: true });
  }

  try {
    fchmodSync(fd, PRIVATE_FILE_MODE);
  } catch (error) {
    cleanupOutput();
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    let exceeded = false;
    let writeError: Error | undefined;
    /**
     * Settles the outer promise once and releases or removes the output file.
     */
    function finish(error?: Error): void {
      if (settled) {
        return;
      }

      settled = true;
      if (error !== undefined) {
        cleanupOutput();
        reject(error);
      } else {
        closeFd();
        resolve();
      }
    }

    const child = spawn(
      'git',
      ['-c', 'core.hooksPath=/dev/null', 'bundle', 'create', '-', payload.ref, `^${payload.base}`],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    child.stdout.on('data', (chunk: Buffer) => {
      if (exceeded || writeError !== undefined) {
        return;
      }

      totalBytes += chunk.length;
      if (totalBytes > payload.maxBytes) {
        exceeded = true;
        child.stdout.destroy();
        child.kill('SIGKILL');
        return;
      }

      try {
        writeFullBuffer(fd, chunk);
      } catch (error) {
        writeError = error instanceof Error ? error : new Error(String(error));
        child.stdout.destroy();
        child.kill('SIGKILL');
      }
    });

    child.once('error', (error) => {
      finish(new Error(`Failed to execute git bundle create: ${error.message}`));
    });

    child.once('close', (code, signal) => {
      if (writeError !== undefined) {
        finish(writeError);
        return;
      }

      if (exceeded) {
        finish(new Error(`Git bundle exceeded maximum size of ${payload.maxBytes} bytes`));
        return;
      }

      if (code !== 0 || signal !== null) {
        finish(new Error(`git bundle create failed (exit ${code ?? signal})`));
        return;
      }

      finish();
    });
  });
}

/**
 * Writes the entire contents of `chunk` to `fd`, retrying after short writes.
 */
function writeFullBuffer(fd: number, chunk: Buffer): void {
  let offset = 0;
  while (offset < chunk.length) {
    const written = writeSync(fd, chunk, offset, chunk.length - offset);
    offset += written;
  }
}
