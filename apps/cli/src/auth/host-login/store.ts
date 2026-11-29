import type { JsonValue } from '@agent-box/agent-api';
import type { Stats } from 'node:fs';

import { decodeJson, isJsonValue } from '@agent-box/agent-api';
import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

import {
  assertPrivateDirectory as assertDirectory,
  GROUP_OR_OTHER_ACCESS,
  GROUP_OR_OTHER_WRITE,
  isMissingFile,
  makePrivateDirectory as makeDirectory,
  PRIVATE_FILE_MODE,
  readPrivateFile,
} from '../../private-files.ts';

/**
 * Upper byte limit enforced when reading a private JSON credential or identity file.
 */
const MAX_STORE_BYTES = 64 * 1024;

/**
 * SQLite journal and WAL suffixes that must also be regular, single-link, user-owned files.
 */
const DB_SIDECARS = ['-wal', '-shm', '-journal'];

/**
 * Creates a user-only profile directory and refuses an existing link, foreign owner or public mode.
 */
export const makePrivateDirectory = (path: string, recursive = false): void => {
  makeDirectory(path, { recursive, unsafe: unsafeStore });
};

/**
 * Ensures a native login profile directory belongs to the current user and is private.
 */
export const assertPrivateDirectory = (path: string): void => {
  assertDirectory(path, unsafeStore);
};

/**
 * Reads a user-only JSON store through a bounded regular-file descriptor, rejecting symlinks.
 */
export const readPrivateJson = (path: string): JsonValue => {
  try {
    const content = readPrivateFile(path, {
      maxBytes: MAX_STORE_BYTES,
      forbiddenMode: GROUP_OR_OTHER_ACCESS,
      singleLink: true,
    });
    if (content === undefined) {
      throw unsafeStore();
    }

    const parsed = decodeJson(content);
    if (!isJsonValue(parsed)) {
      throw unsafeStore();
    }

    return parsed;
  } catch {
    throw unsafeStore();
  }
};

/**
 * Saves non-secret profile identity in a fresh private file in the unpublished profile.
 */
export const writeProfileIdentity = (
  path: string,
  identity: { account: string; identity: string },
): void => {
  writeFileSync(path, JSON.stringify(identity), {
    encoding: 'utf8',
    flag: 'wx',
    mode: PRIVATE_FILE_MODE,
  });
};

/**
 * Rejects linked or foreign-owned SQLite files and verifies containment in a private profile.
 */
export const assertPrivateDatabase = (profile: string, path: string): void => {
  if (!isAbsolute(profile) || resolve(path) !== path || !path.startsWith(profile + sep)) {
    throw unsafeStore();
  }

  assertPrivateDirectory(profile);
  for (let parent = dirname(path); parent !== profile; parent = dirname(parent)) {
    const info = checkedEntry(parent);
    if (!info?.isDirectory()) {
      throw unsafeStore();
    }
  }

  checkDatabaseFile(path, false);
  for (const sidecar of DB_SIDECARS) {
    checkDatabaseFile(path + sidecar, true);
  }
};

/**
 * Verifies that a SQLite file or sidecar is a single-link regular file owned by the current user.
 * When `optional` is true, a missing file is ignored.
 */
const checkDatabaseFile = (path: string, optional: boolean): void => {
  const info = checkedEntry(path);
  if (optional && info === undefined) {
    return;
  }

  if (!info?.isFile() || info.nlink !== 1) {
    throw unsafeStore();
  }
};

/**
 * Calls `lstatSync` on `path`, verifying current-user ownership and no group/other write bits.
 * Returns `undefined` when the entry does not exist and throws on any other failure or unsafe
 * mode.
 */
const checkedEntry = (path: string): Stats | undefined => {
  try {
    const info = lstatSync(path);
    if (info.uid !== process.getuid?.() || (info.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      throw unsafeStore();
    }

    return info;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }

    throw unsafeStore();
  }
};

/**
 * Builds the generic error thrown whenever a host-login profile directory or store fails
 * validation.
 */
const unsafeStore = (): Error => new Error('Could not safely read the private host login profile.');
