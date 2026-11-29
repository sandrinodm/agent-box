import { parseJson } from '@agent-box/agent-api';
import { escapeOutput } from '@agent-box/smolvm';
import { lstatSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { Lock } from '../lock.ts';
import type { WorkspaceKind } from './identity.ts';

import { withLock } from '../lock.ts';
import {
  GROUP_OR_OTHER_WRITE,
  isMissingFile,
  makePrivateDirectory,
  readPrivateFile,
  syncDirectory,
  writePrivateFile,
} from '../private-files.ts';
import { isUuid } from './identity.ts';

/**
 * The marker file inside a marker directory. It holds exactly `{"id": "<uuid>"}`.
 */
const MARKER_FILE = 'workspace.json';

/**
 * Guards writes of the marker beside it. It stays in the folder, not in the home, so every abx home
 * that uses the folder shares it.
 */
const MARKER_LOCK = 'workspace.lock';

/**
 * The name of the common Git directory inside a non-bare repository.
 */
const GIT_DIRECTORY = '.git';

/**
 * The marker directory inside a common Git directory, beside the landing lock.
 */
const GIT_MARKER_DIRECTORY = 'abx';

/**
 * The marker directory inside a scratch folder.
 */
const SCRATCH_MARKER_DIRECTORY = '.abx';

/**
 * Largest accepted marker. A valid one is about 50 bytes.
 */
const MAX_MARKER_BYTES = 256;

/**
 * How `writeMarker` treats a marker that already exists.
 */
export type MarkerWriteOptions = {
  /**
   * Overwrites any existing marker, valid or not. Without it, an existing valid marker wins and a
   * malformed one is an error.
   */
  replace?: boolean;

  /**
   * Runs inside the marker lock with the id the marker holds before the write, or undefined when
   * there is none, and refuses the write by throwing. A malformed marker is an error before it
   * runs.
   */
  check?: (current: string | undefined) => void;
};

/**
 * Returns the folder a Git workspace is recorded under: the parent of a common Git directory named
 * `.git`, otherwise the common directory itself. Linked worktrees of one repository share it.
 */
export const gitWorkspacePath = (commonDir: string): string =>
  basename(commonDir) === GIT_DIRECTORY ? dirname(commonDir) : commonDir;

/**
 * Returns the marker directory of a workspace folder as returned by `gitWorkspacePath` or a
 * canonical scratch folder.
 */
export const markerDirectory = (kind: WorkspaceKind, path: string): string => {
  if (kind === 'scratch') {
    return join(path, SCRATCH_MARKER_DIRECTORY);
  }

  const commonDir = join(path, GIT_DIRECTORY);
  return join(isDirectory(commonDir) ? commonDir : path, GIT_MARKER_DIRECTORY);
};

/**
 * Reads the workspace id from a marker directory: `<git common dir>/abx` or `<folder>/.abx`.
 * Returns undefined when the directory or the marker is missing. A marker is untrusted input, since
 * a downloaded folder can ship one: it must be a regular file owned by the user that other users
 * cannot write, in a real directory with the same rules, holding exactly one `id` key with a UUID.
 * Anything else is an error, never treated as missing.
 */
export const readMarker = (directory: string): string | undefined => {
  if (!isMarkerDirectory(directory)) {
    return undefined;
  }

  const path = join(directory, MARKER_FILE);
  let content: string | undefined;
  try {
    content = readPrivateFile(path, {
      maxBytes: MAX_MARKER_BYTES,
      forbiddenMode: GROUP_OR_OTHER_WRITE,
      singleLink: false,
    });
  } catch {
    throw invalidMarker(path);
  }

  if (content === undefined) {
    return undefined;
  }

  const id = parseMarker(content);
  if (id === undefined) {
    throw invalidMarker(path);
  }

  return id;
};

/**
 * Writes a marker under the marker lock beside it, creating the private marker directory. Without
 * `replace`, a marker written by another process first wins and its id is returned. Returns the id
 * the marker now holds.
 */
export const writeMarker = (
  directory: string,
  id: string,
  lock: Lock,
  options: MarkerWriteOptions = {},
): string => {
  assertMarkerId(id);
  return withMarkerLock(directory, lock, () => {
    options.check?.(readMarker(directory));
    if (!options.replace) {
      const existing = readMarker(directory);
      if (existing !== undefined) {
        return existing;
      }
    }

    writeMarkerFile(join(directory, MARKER_FILE), id);
    return id;
  });
};

/**
 * Replaces the marker and publishes a related registry change while other marker writers are
 * excluded. The publisher may take the registry lock. Registry writers never take a marker lock. On
 * failure, restores the previous marker before releasing the marker lock.
 */
export const replaceMarkerAndPublish = <T>(
  directory: string,
  id: string,
  lock: Lock,
  operation: {
    check: (previous: string | undefined) => void;
    publish: (previous: string | undefined) => T;
  },
): T => {
  assertMarkerId(id);
  const path = join(directory, MARKER_FILE);
  return withMarkerLock(directory, lock, () => {
    const previous = readMarker(directory);
    operation.check(previous);
    try {
      if (previous !== id) {
        writeMarkerFile(path, id);
      }

      return operation.publish(previous);
    } catch (error) {
      if (previous !== id && readMarker(directory) === id) {
        restoreMarkerFile(directory, path, previous);
      }

      throw error;
    }
  });
};

/**
 * Creates a missing marker directory and excludes writers from every abx home during `action`.
 */
const withMarkerLock = <T>(directory: string, lock: Lock, action: () => T): T => {
  if (!isMarkerDirectory(directory)) {
    makePrivateDirectory(directory, { unsafe: () => unsafeMarkerDirectory(directory) });
  }

  return withLock(lock, join(directory, MARKER_LOCK), action);
};

/**
 * Durably replaces the marker with an already validated id while the caller holds its lock.
 */
const writeMarkerFile = (path: string, id: string): void => {
  writePrivateFile(path, `${JSON.stringify({ id })}\n`, { durable: true });
};

/**
 * Restores the previous marker under its lock, syncing the directory if the rollback removes it.
 */
const restoreMarkerFile = (directory: string, path: string, previous: string | undefined): void => {
  if (previous === undefined) {
    rmSync(path, { force: true });
    syncDirectory(directory);
  } else {
    writeMarkerFile(path, previous);
  }
};

/**
 * Rejects a noncanonical workspace id before writing it to a marker.
 */
const assertMarkerId = (id: string): void => {
  if (!isUuid(id)) {
    throw new Error('Invalid workspace id.');
  }
};

/**
 * Reports whether a marker directory exists. Throws when it is a link, another file type, owned by
 * someone else or writable by other users.
 */
const isMarkerDirectory = (directory: string): boolean => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }

    throw unsafeMarkerDirectory(directory);
  }

  const owned = info.uid === process.getuid?.();
  if (!info.isDirectory() || !owned || (info.mode & GROUP_OR_OTHER_WRITE) !== 0) {
    throw unsafeMarkerDirectory(directory);
  }

  return true;
};

/**
 * Reports whether a path is a real directory, not a link to one.
 */
const isDirectory = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Returns the id of a marker that is exactly one `id` key holding a lowercase UUID.
 */
const parseMarker = (content: string): string | undefined => {
  const value: unknown = parseJson(content);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }

  const keys = Object.keys(value);
  if (keys.length !== 1 || !('id' in value) || !isUuid(value.id)) {
    return undefined;
  }

  return value.id;
};

/**
 * The refusal for a marker that is unsafe to read or does not hold exactly one valid id.
 */
const invalidMarker = (path: string): Error =>
  new Error(
    `${escapeOutput(path)} is not a valid abx workspace marker. ` +
      'Remove it to give this folder a new workspace.',
  );

/**
 * The refusal for a marker directory that is a link, belongs to someone else or is writable by
 * other users.
 */
const unsafeMarkerDirectory = (directory: string): Error =>
  new Error(
    `${escapeOutput(directory)} must be a directory owned by you that other users cannot write.`,
  );
