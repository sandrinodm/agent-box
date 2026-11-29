import type { BigIntStats, Stats } from 'node:fs';

import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * POSIX mode applied when creating or tightening private guest directories (owner rwx only).
 */
const DIRECTORY_MODE = 0o700;

/**
 * POSIX mode applied to staged private files before atomic rename (owner rw only).
 */
const FILE_MODE = 0o600;

/**
 * Permission bitmask matching group-write or world-write bits that disqualify a private directory.
 */
const GROUP_WORLD_WRITE = 0o022;

/**
 * POSIX UID for root, rejected by `guestHome` so guest helpers never operate on `/root`.
 */
const ROOT_UID = 0;

/**
 * Required hard-link count for an owned regular file so shared-inode aliases are rejected.
 */
const SINGLE_LINK = 1;

/**
 * `BigIntStats` fields compared by `checkUnchanged` to detect concurrent file replacement or edits.
 */
const STAT_IDENTITY_KEYS = ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'size'] as const;

/**
 * Options for validating or creating an owned guest directory without following symlinks.
 */
export type OwnedDirectoryOptions = {
  /**
   * When true, create the directory with mode `0o700` before opening and verifying it.
   */
  readonly create?: boolean;

  /**
   * Permission bitmask disallowed on the directory; defaults to `0` (only group/world write is
   * checked).
   */
  readonly forbidden?: number;

  /**
   * When true, `fchmod` the opened directory to `0o700` if any `forbidden` bit is set instead of
   * throwing.
   */
  readonly tighten?: boolean;
};

/**
 * Options for reading an owned regular file up to a strict byte bound.
 */
export type ReadOwnedOptions = {
  /**
   * Maximum allowed file size in bytes; larger files throw before or during reading.
   */
  readonly maxBytes: number;

  /**
   * Permission bitmask disallowed on the file; defaults to `0`.
   */
  readonly forbidden?: number;
};

/**
 * Raw bytes and bigint file metadata returned by `readOwnedBytes`.
 */
export type OwnedBytes = {
  /**
   * Bigint `fstat` snapshot captured on the opened descriptor for later `checkUnchanged` checks.
   */
  readonly stat: BigIntStats;

  /**
   * Exact file contents read from the descriptor, bounded by `maxBytes`.
   */
  readonly bytes: Buffer;
};

/**
 * Decoded UTF-8 text and bigint file metadata returned by `readOwnedFile`.
 */
export type OwnedFile = {
  /**
   * Bigint `fstat` snapshot captured on the opened descriptor for later `checkUnchanged` checks.
   */
  readonly stat: BigIntStats;

  /**
   * Strictly decoded UTF-8 text of the file.
   */
  readonly text: string;
};

/**
 * Options for atomically staging and renaming a private file into place.
 */
export type ReplaceFileOptions = {
  /**
   * Filename prefix passed to `mkdtempSync` inside the target directory for the temporary staging
   * folder.
   */
  readonly prefix: string;

  /**
   * Prior `BigIntStats` expected at the destination path, or `undefined` when expecting absence.
   */
  readonly previous?: BigIntStats | undefined;

  /**
   * When true, flush the staged file on write and `fsync` the parent directory after rename.
   */
  readonly durable?: boolean;
};

/**
 * Returns the guest home directory after rejecting root, missing or relative paths, and any home
 * directory that is not owned by the caller or allows group or world writes. Throws on failure.
 */
export const guestHome = (explicitHome?: string): string => {
  const uid = currentUid();
  const home = explicitHome ?? process.env.HOME;
  if (uid === ROOT_UID || !home || !isAbsolute(home)) {
    throw new Error('Guest home directory must be an absolute path for a non-root user');
  }

  return ownedDirectory(home);
};

/**
 * Opens a directory without following symlinks and verifies caller ownership and write isolation.
 * Creates the directory with mode `0o700` first when `create` is true. Rejects any bits in
 * `forbidden`, or tightens the directory to `0o700` when `tighten` is true. Throws on failure.
 */
export const ownedDirectory = (target: string, options: OwnedDirectoryOptions = {}): string => {
  const { create = false, forbidden = 0, tighten = false } = options;
  if (create) {
    try {
      mkdirSync(target, { mode: DIRECTORY_MODE });
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) {
        throw error;
      }
    }
  }

  const uid = currentUid();
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY;
  const fd = openSync(target, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & GROUP_WORLD_WRITE) !== 0) {
      throw new Error('Directory is not privately owned by the guest user');
    }

    if ((stat.mode & forbidden) !== 0) {
      if (!tighten) {
        throw new Error('Directory permissions exceed allowed mode bits');
      }

      fchmodSync(fd, DIRECTORY_MODE);
    }
  } finally {
    closeSync(fd);
  }

  return target;
};

/**
 * Reports whether `stat` describes a regular file owned by the caller with a single hard link and
 * none of the `forbidden` mode bits set. Throws if POSIX user identity is unavailable.
 */
export const isOwnedFile = (stat: Stats | BigIntStats, forbidden = 0): boolean => {
  const uid = currentUid();
  return (
    stat.isFile() &&
    Number(stat.uid) === uid &&
    Number(stat.nlink) === SINGLE_LINK &&
    (Number(stat.mode) & forbidden) === 0
  );
};

/**
 * Reads an owned regular file as raw bytes without following symlinks, enforcing `maxBytes` and
 * `forbidden` mode bits. Returns `undefined` when the file does not exist and throws on any
 * ownership, link, size, or I/O violation.
 */
export const readOwnedBytes = (
  target: string,
  options: ReadOwnedOptions,
): OwnedBytes | undefined => {
  const { maxBytes, forbidden = 0 } = options;
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(target, flags);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) {
      return undefined;
    }

    throw error;
  }

  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!isOwnedFile(stat, forbidden) || stat.size > BigInt(maxBytes)) {
      throw new Error(`File failed ownership checks or exceeded ${maxBytes} bytes`);
    }

    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) {
        break;
      }

      size += count;
    }

    if (size > maxBytes || BigInt(size) !== stat.size) {
      throw new Error(`File size changed during read or exceeded ${maxBytes} bytes`);
    }

    return { stat, bytes: buffer.subarray(0, size) };
  } finally {
    closeSync(fd);
  }
};

/**
 * Reads an owned regular file as strict UTF-8 without following symlinks. Returns `undefined` when
 * the file is absent and throws on invalid UTF-8 or any check performed by `readOwnedBytes`.
 */
export const readOwnedFile = (target: string, options: ReadOwnedOptions): OwnedFile | undefined => {
  const result = readOwnedBytes(target, options);
  if (result === undefined) {
    return undefined;
  }

  const text = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes);
  return { stat: result.stat, text };
};

/**
 * Verifies that `target` still matches `previous` (`undefined` meaning absent) across device,
 * inode, timestamps, and byte size. Throws when the file appeared, disappeared, or changed.
 */
export const checkUnchanged = (target: string, previous: BigIntStats | undefined): void => {
  const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (previous === undefined && stat === undefined) {
    return;
  }

  if (stat === undefined || previous === undefined) {
    throw new Error('Target file state changed before replacement');
  }

  for (const key of STAT_IDENTITY_KEYS) {
    if (stat[key] !== previous[key]) {
      throw new Error('Target file metadata changed before replacement');
    }
  }
};

/**
 * Writes `content` to a private `0o600` file inside a temporary staging directory under
 * `directory`, checks that the destination still matches `previous`, and renames it into place.
 * Flushes the file and fsyncs `directory` when `durable` is true. Throws on conflict or I/O error.
 */
export const replaceFile = (
  directory: string,
  name: string,
  content: string | Buffer,
  options: ReplaceFileOptions,
): void => {
  const { prefix, previous, durable = false } = options;
  const temporary = mkdtempSync(join(directory, prefix));
  try {
    const staged = join(temporary, name);
    writeFileSync(staged, content, { mode: FILE_MODE, flag: 'wx', flush: durable });
    checkUnchanged(join(directory, name), previous);
    renameSync(staged, join(directory, name));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }

  if (durable) {
    fsyncDirectory(directory);
  }
};

/**
 * Removes `name` inside `directory` (ignoring absence) and fsyncs `directory` so the unlink is
 * durable across crashes. Throws if removing or syncing fails.
 */
export const removeFileDurable = (directory: string, name: string): void => {
  rmSync(join(directory, name), { force: true });
  fsyncDirectory(directory);
};

/**
 * Checks whether an unknown caught error carries a matching Node errno `code`.
 */
export const isErrnoCode = (error: unknown, code: string): boolean => {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
};

/**
 * Return the process's real POSIX UID, throwing on platforms where `process.getuid` is unavailable.
 */
const currentUid = (): number => {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error('POSIX user identity is unavailable');
  }

  return uid;
};

/**
 * Open `directory` without following symlinks and call `fsync` on its descriptor so prior renames
 * or unlinks persist across crashes.
 */
const fsyncDirectory = (directory: string): void => {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY;
  const fd = openSync(directory, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};
