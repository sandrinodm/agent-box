import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/**
 * Permission bits for a file only its owner may read or write.
 */
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Permission bits for a directory only its owner may list, enter or change.
 */
export const PRIVATE_DIRECTORY_MODE = 0o700;

/**
 * Mode mask matching any permission granted to the group or to other users.
 */
export const GROUP_OR_OTHER_ACCESS = 0o077;

/**
 * Mode mask matching write permission granted to the group or to other users.
 */
export const GROUP_OR_OTHER_WRITE = 0o022;

/**
 * How a private file is replaced. `durable` also syncs the file and its directory, so the new
 * content survives a crash right after the write returns.
 */
export type PrivateWriteOptions = {
  /**
   * Syncs the staged file and its parent directory after renaming so the replacement survives a
   * crash.
   */
  durable: boolean;
};

/**
 * The checks a private file must pass before its content is returned.
 */
export type PrivateReadOptions = {
  /**
   * Largest accepted file size in bytes.
   */
  maxBytes: number;

  /**
   * Permission bits that must be clear, such as `GROUP_OR_OTHER_ACCESS`.
   */
  forbiddenMode: number;

  /**
   * Rejects a file that has more than one hard link.
   */
  singleLink: boolean;
};

/**
 * Atomically replaces a user-only file through an exclusive temporary file beside it. Throws the
 * file system error if the directory is missing or the write fails, and never leaves the temporary
 * file behind.
 */
export const writePrivateFile = (
  path: string,
  content: string,
  options: PrivateWriteOptions,
): void => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const staged = openSync(temporary, 'wx', PRIVATE_FILE_MODE);
    try {
      writeFileSync(staged, content);
      if (options.durable) {
        fsyncSync(staged);
      }
    } finally {
      closeSync(staged);
    }

    renameSync(temporary, path);
    if (options.durable) {
      syncDirectory(dirname(path));
    }
  } finally {
    rmSync(temporary, { force: true });
  }
};

/**
 * Reads a bounded regular file owned by the current user through an `O_NOFOLLOW` descriptor.
 * Returns undefined if the file is missing. Throws for a symlink, another file type, a foreign
 * owner, a forbidden mode, an extra hard link when `singleLink` is set, or more than `maxBytes`.
 */
export const readPrivateFile = (path: string, options: PrivateReadOptions): string | undefined => {
  let descriptor: number;
  try {
    // A nonblocking open rejects named pipes without waiting for them to produce input.
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }

    throw unsafePrivateFile();
  }

  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw unsafePrivateFile();
    }

    if (info.size > options.maxBytes || (info.mode & options.forbiddenMode) !== 0) {
      throw unsafePrivateFile();
    }

    if (options.singleLink && info.nlink !== 1) {
      throw unsafePrivateFile();
    }

    return readBounded(descriptor, options.maxBytes);
  } finally {
    closeSync(descriptor);
  }
};

/**
 * Creates a user-only directory and refuses an existing link, foreign owner or public mode. Throws
 * the error from `unsafe` when the directory cannot be created or fails the checks.
 */
export const makePrivateDirectory = (
  path: string,
  options: { recursive?: boolean; unsafe?: () => Error } = {},
): void => {
  const unsafe = options.unsafe ?? unsafePrivateDirectory;
  try {
    mkdirSync(path, { mode: PRIVATE_DIRECTORY_MODE, recursive: options.recursive ?? false });
  } catch (error) {
    if (!isExistingFile(error)) {
      throw unsafe();
    }
  }

  assertPrivateDirectory(path, unsafe);
};

/**
 * Ensures a path is a real directory owned by the current user with no group or other access.
 * Throws the error from `unsafe` for a missing path, a link, a foreign owner or a public mode.
 */
export const assertPrivateDirectory = (
  path: string,
  unsafe: () => Error = unsafePrivateDirectory,
): void => {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw unsafe();
  }

  const owned = info.uid === process.getuid?.();
  if (!info.isDirectory() || !owned || (info.mode & GROUP_OR_OTHER_ACCESS) !== 0) {
    throw unsafe();
  }
};

/**
 * Flushes a directory entry change, such as a rename or removal, to disk. Refuses a symlink in
 * place of the directory.
 */
export const syncDirectory = (directory: string): void => {
  const descriptor = openSync(
    directory,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
};

/**
 * Reports whether a file system call failed because the path does not exist.
 */
export const isMissingFile = (error: unknown): boolean => hasErrorCode(error, 'ENOENT');

/**
 * Reports whether a file system call failed because the path already exists.
 */
export const isExistingFile = (error: unknown): boolean => hasErrorCode(error, 'EEXIST');

/**
 * Reads up to `maxBytes` UTF-8 bytes from an open file descriptor, throwing if the file grows past
 * the limit.
 */
const readBounded = (descriptor: number, maxBytes: number): string => {
  // One spare byte detects a file that grew past the limit after the size check.
  const buffer = Buffer.alloc(maxBytes + 1);
  let size = 0;
  while (size < buffer.length) {
    const count = readSync(descriptor, buffer, size, buffer.length - size, null);
    if (count === 0) {
      break;
    }

    size += count;
  }

  if (size > maxBytes) {
    throw unsafePrivateFile();
  }

  return buffer.toString('utf8', 0, size);
};

/**
 * Reports whether an unknown thrown value is an Error with the given Node.js `code` property.
 */
const hasErrorCode = (error: unknown, code: string): boolean => {
  return error instanceof Error && 'code' in error && error.code === code;
};

/**
 * Builds the generic refusal error when a private file fails ownership, mode, link, or size checks.
 */
const unsafePrivateFile = (): Error => new Error('Could not safely read a private file.');

/**
 * The default refusal for a private directory that fails its checks.
 */
const unsafePrivateDirectory = (): Error => new Error('Could not safely use a private directory.');
