import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';

import type { VerifyGuestPayload } from '../types.ts';

import { verifyEgress } from './verify-egress.ts';

/**
 * Expected numeric user ID of the unprivileged guest agent account.
 */
const EXPECTED_UID = 1000;

/**
 * Expected numeric group ID of the unprivileged guest agent account.
 */
const EXPECTED_GID = 1000;

/**
 * Expected Unix login name of the unprivileged guest agent account.
 */
const EXPECTED_USERNAME = 'agent';

/**
 * Fixed working directory inside the guest VM that must be writable by the agent user.
 */
const GUEST_WORK_DIR = '/work';

/**
 * Guest CLI utilities that every published template image must provide on `PATH`.
 */
const REQUIRED_GUEST_TOOLS = ['git', 'dtach', 'tic', 'curl', 'getent', 'timeout', 'ps'] as const;

/**
 * Numeric user ID required for root-owned guest helper binaries.
 */
const ROOT_UID = 0;

/**
 * Required file permission bits (`0755`) for installed guest helper binaries.
 */
const EXPECTED_HELPER_MODE = 0o755;

/**
 * Bitmask extracting standard rwx permission bits from `stat.mode`.
 */
const MODE_PERMISSIONS_MASK = 0o777;

/**
 * Direct IPv4 URL probed during guest verification to confirm offline egress denial.
 */
const BLOCKED_IPV4_URL = 'http://1.1.1.1/';

/**
 * Chunk size in bytes used when streaming helper files into SHA-256 verification.
 */
const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * Verifies a restored guest template clone before publication: account identity, writable `/work`,
 * installed guest utilities, Debian architecture, absent build marker, root-owned helper digests,
 * and offline egress denial.
 *
 * Throws an `Error` describing the first invariant that fails.
 */
export async function verifyGuest(payload: VerifyGuestPayload): Promise<void> {
  assertAgentAccount();
  assertDirectory(payload.home);
  accessSync(GUEST_WORK_DIR, constants.W_OK);
  for (const tool of REQUIRED_GUEST_TOOLS) {
    assertToolAvailable(tool);
  }

  assertGuestArchitecture(payload.guestArch);
  if (lstatSync(payload.markerPath, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`Build marker still exists at ${payload.markerPath}`);
  }

  verifyRootHelper(payload.cliPath, payload.cliDigest);
  verifyRootHelper(payload.sessionPath, payload.sessionDigest);
  await verifyEgress({
    blockedHost: payload.blockedHost,
    blockedIpv4Url: BLOCKED_IPV4_URL,
  });
}

/**
 * Verifies that the process is running as the unprivileged `agent` account (`1000:1000`).
 */
function assertAgentAccount(): void {
  const uid = process.getuid?.();
  if (uid !== EXPECTED_UID) {
    throw new Error(`Expected uid ${EXPECTED_UID}, got ${String(uid)}`);
  }

  const gid = process.getgid?.();
  if (gid !== EXPECTED_GID) {
    throw new Error(`Expected gid ${EXPECTED_GID}, got ${String(gid)}`);
  }

  const username = userInfo().username;
  if (username !== EXPECTED_USERNAME) {
    throw new Error(`Expected username "${EXPECTED_USERNAME}", got "${username}"`);
  }
}

/**
 * Verifies that `directoryPath` exists and is a directory.
 */
function assertDirectory(directoryPath: string): void {
  const info = statSync(directoryPath);
  if (!info.isDirectory()) {
    throw new Error(`Expected directory at ${directoryPath}`);
  }
}

/**
 * Verifies that `tool` resolves to an executable regular file somewhere on `PATH`.
 */
function assertToolAvailable(tool: string): void {
  const pathValue = process.env.PATH ?? '';
  for (const entry of pathValue.split(delimiter)) {
    if (entry === '') {
      continue;
    }

    const candidate = join(entry, tool);
    try {
      const info = statSync(candidate);
      if (info.isFile()) {
        accessSync(candidate, constants.X_OK);
        return;
      }
    } catch {
      continue;
    }
  }

  throw new Error(`Required guest tool not found on PATH: ${tool}`);
}

/**
 * Verifies that `dpkg --print-architecture` matches `expectedArch`.
 */
function assertGuestArchitecture(expectedArch: string): void {
  const result = spawnSync('dpkg', ['--print-architecture'], { encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error('Could not query dpkg architecture');
  }

  const actual = result.stdout.trim();
  if (actual !== expectedArch) {
    throw new Error(`Expected guest architecture ${expectedArch}, got ${actual}`);
  }
}

/**
 * Verifies that a guest helper path is a root-owned, mode `0755`, non-symlink regular file whose
 * SHA-256 digest matches `expectedDigest`.
 */
function verifyRootHelper(filePath: string, expectedDigest: string): void {
  const linkStat = lstatSync(filePath);
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error(`Helper must be a regular non-symlink file: ${filePath}`);
  }

  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new Error(`Helper must be a regular file: ${filePath}`);
    }

    if (fileStat.uid !== ROOT_UID) {
      throw new Error(`Helper must be owned by root: ${filePath}`);
    }

    if ((fileStat.mode & MODE_PERMISSIONS_MASK) !== EXPECTED_HELPER_MODE) {
      throw new Error(`Helper must have mode 0755: ${filePath}`);
    }

    const digest = sha256FromFd(fd);
    if (digest !== expectedDigest.toLowerCase()) {
      throw new Error(`Helper SHA-256 digest mismatch: ${filePath}`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Streams an open file descriptor into SHA-256 and returns its lowercase hex digest.
 */
function sha256FromFd(fd: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  for (
    let bytesRead = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    bytesRead > 0;
    bytesRead = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null)
  ) {
    hash.update(buffer.subarray(0, bytesRead));
  }

  return hash.digest('hex');
}
