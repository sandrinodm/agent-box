import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Public executable mode assigned to installed binaries and parent directories.
 */
export const PUBLIC_EXECUTABLE_MODE = 0o755;

/**
 * Standard non-group-writable umask applied while extracting reviewed tarballs.
 */
export const DEFAULT_UMASK = 0o022;

/**
 * Bitmask testing whether any execute bit is set on a file mode.
 */
export const EXECUTABLE_MODE_MASK = 0o111;

/**
 * Random byte length appended to temporary sibling paths during atomic installs.
 */
const RANDOM_SUFFIX_BYTES = 6;

/**
 * Copies a verified binary into a sibling temp file with mode `0755` and renames it atomically.
 */
export function installExecutableAtomically(sourcePath: string, destinationPath: string): void {
  const parentDir = dirname(destinationPath);
  mkdirSync(parentDir, { recursive: true, mode: PUBLIC_EXECUTABLE_MODE });
  const tempPath = join(
    parentDir,
    `.abx-install-${randomBytes(RANDOM_SUFFIX_BYTES).toString('hex')}`,
  );
  try {
    copyFileSync(sourcePath, tempPath);
    chmodSync(tempPath, PUBLIC_EXECUTABLE_MODE);
    renameSync(tempPath, destinationPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Verifies that `filePath` is executable and optionally non-empty.
 */
export function assertExecutableFile(filePath: string, requireNonEmpty: boolean): void {
  const fileStat = statSync(filePath);
  if ((fileStat.mode & EXECUTABLE_MODE_MASK) === 0 || (requireNonEmpty && fileStat.size === 0)) {
    throw new Error(`Invalid launcher at ${filePath}`);
  }
}

/**
 * Verifies that `filePath` is a non-empty regular file.
 */
export function assertNonEmptyRegularFile(filePath: string): void {
  const fileStat = statSync(filePath);
  if (!fileStat.isFile() || fileStat.size === 0) {
    throw new Error(`Required bundle file is missing or empty: ${filePath}`);
  }
}

/**
 * Verifies that `targetPath` does not already exist as a file, directory, or symlink.
 */
export function assertPathAbsent(targetPath: string): void {
  if (lstatSync(targetPath, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`Target path already exists: ${targetPath}`);
  }
}

/**
 * Moves a staged directory to `targetDir`, falling back to a sibling copy-and-rename on `EXDEV`.
 */
export function moveDirectory(sourceDir: string, targetDir: string): void {
  try {
    renameSync(sourceDir, targetDir);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EXDEV')) {
      throw error;
    }

    const tempTarget = join(
      dirname(targetDir),
      `.abx-stage-${randomBytes(RANDOM_SUFFIX_BYTES).toString('hex')}`,
    );
    try {
      cpSync(sourceDir, tempTarget, {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      chmodSync(tempTarget, PUBLIC_EXECUTABLE_MODE);
      renameSync(tempTarget, targetDir);
      rmSync(sourceDir, { recursive: true, force: true });
    } catch (copyError) {
      rmSync(tempTarget, { recursive: true, force: true });
      throw copyError;
    }
  }
}
