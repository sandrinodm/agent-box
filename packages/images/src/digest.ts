import { systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';

import { IMAGE_DIGEST, invalidMetadata } from './metadata.ts';

/**
 * Maximum stdout bytes accepted from the host SHA-256 command (`<64-hex> <path>\n`).
 */
const DIGEST_OUTPUT_LIMIT_BYTES = 1024;

/**
 * Maximum milliseconds allowed for hashing an offline template sidecar before killing the tool.
 */
const DIGEST_TIMEOUT_MS = 2 * 60_000;

/**
 * Selects the fixed system tool used for offline template SHA-256 verification.
 */
export const packHashTool = (os: string): 'sha256sum' | 'shasum' =>
  os === 'linux' ? 'sha256sum' : 'shasum';

// A renewal process verifies the same immutable image repeatedly. Never reuse a hash
// after its inode or change time moves, including replacement by a same-size file.
let lastDigest: { path: string; identity: string; digest: string } | undefined;

/**
 * Checks a sidecar SHA-256 digest, rejecting a file changed during calculation.
 */
export const matchesDigest = (path: string, digest: string): boolean => {
  const before = imageIdentity(path);
  if (before && lastDigest?.path === path && lastDigest.identity === before) {
    return lastDigest.digest === digest;
  }

  const actual = digestFile(path);
  if (before) {
    if (imageIdentity(path) !== before) {
      return false;
    }

    lastDigest = { path, identity: before, digest: actual };
  }

  return actual === digest;
};

/**
 * Calculates the SHA-256 digest of a regular file. Throws if it cannot be read or hashed.
 */
export const digestFile = (path: string, os: string = process.platform): string => {
  const info = lstatSync(path);
  if (!info.isFile()) {
    throw invalidMetadata();
  }

  const tool = packHashTool(os);
  const args = tool === 'sha256sum' ? ['--', path] : ['-a', '256', '--', path];
  const binary = tool === 'sha256sum' ? systemToolPath('/usr/bin/sha256sum') : '/usr/bin/shasum';
  const result = spawnSync(binary, args, {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    encoding: 'utf8',
    maxBuffer: DIGEST_OUTPUT_LIMIT_BYTES,
    timeout: DIGEST_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const digest =
    result.error === undefined && result.status === 0 ? result.stdout.split('  ', 1)[0] : undefined;
  if (digest === undefined || !IMAGE_DIGEST.test(digest) || !result.stdout.endsWith('\n')) {
    throw new Error('Could not calculate the offline template digest.');
  }

  return digest;
};

/**
 * Computes a filesystem identity key from device, inode, size, and nanosecond timestamps so
 * `matchesDigest` detects file replacement or mutation. Returns `undefined` for non-regular files.
 */
const imageIdentity = (path: string): string | undefined => {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || typeof info.ctimeNs !== 'bigint' || typeof info.mtimeNs !== 'bigint') {
    return undefined;
  }

  return [
    String(info.dev),
    String(info.ino),
    String(info.size),
    String(info.ctimeNs),
    String(info.mtimeNs),
  ].join('/');
};
