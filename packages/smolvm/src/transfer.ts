import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

import type { Backend } from './backend.ts';

import { machineArgs, requireSuccess, run, SmolvmCommandError } from './backend.ts';
import { execArgs } from './exec.ts';

/**
 * Upper bound in milliseconds for a single host-to-guest upload or guest-to-host download before
 * the smolvm subprocess is terminated.
 */
const TRANSFER_TIMEOUT_MS = 2 * 60_000;

/**
 * Owner-only read/write permission bits applied when creating a downloaded file on the host.
 */
const PRIVATE_FILE_MODE = 0o600;

/**
 * Copies a host file into the guest as a private file owned by the agent account.
 */
export const uploadFile = (
  backend: Backend,
  name: string,
  source: string,
  destination: string,
): void => {
  const command = machineArgs(backend, 'cp', [
    '--mode',
    '600',
    '--uid',
    '1000',
    '--gid',
    '1000',
    '--',
    source,
    `${name}:${destination}`,
  ]);
  requireSuccess('upload machine file', run(backend, command, { timeout: TRANSFER_TIMEOUT_MS }));
};

/**
 * Reads a guest file into a new private host file. Throws when the limit is not a positive integer,
 * the destination exists, or the transfer fails or exceeds its byte or time limit.
 */
export const downloadFile = (
  backend: Backend,
  name: string,
  transfer: { readonly source: string; readonly destination: string; readonly limitBytes: number },
): void => {
  const { source, destination, limitBytes } = transfer;
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) {
    throw new Error('A downloaded file must have a positive byte limit.');
  }

  const command = execArgs(backend, name, ['/bin/cat', '--', source], { mode: ['--stream'] });
  const result = spawnSync(backend.binary, command, {
    env: backend.env,
    cwd: '/',
    timeout: TRANSFER_TIMEOUT_MS,
    maxBuffer: limitBytes,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0 || result.stdout.length > limitBytes) {
    const message = 'Machine file download failed or exceeded its byte or time limit.';
    if (!result.error && result.status !== null && result.status !== 0) {
      throw new SmolvmCommandError(message, result.status);
    }

    throw new Error(message, { cause: result.error });
  }

  writeFileSync(destination, result.stdout, { flag: 'wx', mode: PRIVATE_FILE_MODE });
};
