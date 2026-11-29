import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GuestProfileFormat, ProfileTransferPayload } from '../types.ts';

import {
  checkUnchanged,
  guestHome,
  ownedDirectory,
  readOwnedBytes,
  removeFileDurable,
  replaceFile,
} from '../files.ts';
import { extractClaudeGrant, mergeClaudeGrant } from '../formats/claude.ts';
import { extractCodexGrant, mergeCodexGrant } from '../formats/codex.ts';
import { extractOpaqueGrant, mergeOpaqueGrant } from '../formats/opaque.ts';

/**
 * Maximum byte size read from Claude's shared credentials file, which may also hold unrelated keys
 * such as `mcpOAuth` alongside `claudeAiOauth`.
 */
const CLAUDE_FILE_BOUND_BYTES = 1024 * 1024;

/**
 * Temporary file prefix used in the target store directory during atomic profile replacement.
 */
const STAGING_PREFIX = '.abx-profile-';

/**
 * Standard input file descriptor read for base64-encoded profile bytes on `'write'` actions.
 */
const STDIN_FD = 0;

/**
 * Reads or writes a designated guest credential profile file using symlink-safe directory traversal
 * and atomic durable replacement. On `'read'`, returns the extracted grant bytes (or `undefined`
 * when absent) and throws on empty files, oversized grants, or ownership violations. On `'write'`,
 * merges or removes the grant according to `payload.format` and returns `undefined`.
 */
export const transferProfile = (
  payload: ProfileTransferPayload,
  stdinBytes?: Buffer,
): Buffer | undefined => {
  const storeDirectory = resolveStoreDirectory(payload.home, payload.directory);
  validateFileName(payload.file);

  const target = join(storeDirectory, payload.file);
  const readBound = payload.format === 'claude' ? CLAUDE_FILE_BOUND_BYTES : payload.maxBytes;
  const existing = readOwnedBytes(target, { maxBytes: readBound });
  if (existing !== undefined && existing.bytes.length === 0) {
    throw new Error('Guest credential profile file must not be empty');
  }

  if (payload.action === 'read') {
    if (existing === undefined) {
      return undefined;
    }

    const grant = extractGrant(payload.format, existing.bytes);
    if (grant !== undefined && grant.length > payload.maxBytes) {
      throw new Error(`Extracted credential grant exceeds ${payload.maxBytes} bytes`);
    }

    return grant;
  }

  const incoming = stdinBytes !== undefined && stdinBytes.length > 0 ? stdinBytes : undefined;
  const next = mergeGrant(payload.format, existing?.bytes, incoming);
  if (next === undefined) {
    checkUnchanged(target, existing?.stat);
    removeFileDurable(storeDirectory, payload.file);
    return undefined;
  }

  replaceFile(storeDirectory, payload.file, next, {
    prefix: STAGING_PREFIX,
    previous: existing?.stat,
    durable: true,
  });
  return undefined;
};

/**
 * Executes `transferProfile` connected to base64 stdio: reads base64 bytes from fd 0 on `'write'`
 * and writes base64 grant bytes to stdout on `'read'`. Throws on any validation or I/O failure.
 */
export const runProfileTransfer = (payload: ProfileTransferPayload): void => {
  if (payload.action === 'read') {
    const grant = transferProfile(payload);
    if (grant !== undefined) {
      process.stdout.write(grant.toString('base64'));
    }

    return;
  }

  const encoded = readFileSync(STDIN_FD, 'utf8');
  const stdinBytes = encoded.length > 0 ? Buffer.from(encoded, 'base64') : undefined;
  transferProfile(payload, stdinBytes);
};

/**
 * Dispatches format-specific credential grant extraction from raw profile file bytes. Returns
 * `undefined` when no grant is present; throws on malformed payloads or unknown formats.
 */
const extractGrant = (format: GuestProfileFormat, bytes: Buffer): Buffer | undefined => {
  switch (format) {
    case 'opaque':
      return extractOpaqueGrant(bytes);
    case 'claude':
      return extractClaudeGrant(bytes);
    case 'codex':
      return extractCodexGrant(bytes);
    default:
      throw new Error(`Unsupported guest profile format: ${String(format)}`);
  }
};

/**
 * Dispatches format-specific merging of an incoming grant into existing profile file bytes. Returns
 * `undefined` when the resulting profile file should be removed; throws on invalid payloads.
 */
const mergeGrant = (
  format: GuestProfileFormat,
  current: Buffer | undefined,
  next: Buffer | undefined,
): Buffer | undefined => {
  switch (format) {
    case 'opaque':
      return mergeOpaqueGrant(current, next);
    case 'claude':
      return mergeClaudeGrant(current, next);
    case 'codex':
      return mergeCodexGrant(current, next);
    default:
      throw new Error(`Unsupported guest profile format: ${String(format)}`);
  }
};

/**
 * Walks each relative segment under `explicitHome`, creating missing directories with private
 * ownership checks. Throws if any segment attempts upward traversal (`..`) or fails ownership
 * checks.
 */
const resolveStoreDirectory = (explicitHome: string, directory: string): string => {
  let current = guestHome(explicitHome);
  for (const segment of directory.split('/')) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }

    if (segment === '..') {
      throw new Error('Profile store directory must not traverse upward');
    }

    current = ownedDirectory(join(current, segment), { create: true });
  }

  return current;
};

/**
 * Ensures the target profile filename is a single non-traversing path segment. Throws otherwise.
 */
const validateFileName = (file: string): void => {
  if (file.length === 0 || file === '.' || file === '..' || file.includes('/')) {
    throw new Error('Profile file name must be a single path segment');
  }
};
