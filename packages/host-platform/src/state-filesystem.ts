import type { Stats } from 'node:fs';

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { linuxDescriptorMountType, linuxMountType } from './linux-mount.ts';
import { hasOtherWriters } from './linux-permissions.ts';

/**
 * Open state files without following a link or blocking on an unexpected pipe.
 */
const STATE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/**
 * Check that the state directory remains a directory when it is opened for mount attestation.
 */
const STATE_DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

/**
 * Check the nearest existing directory. A link is followed only for an ancestor that you or root
 * own, after its target passes the same checks. When creating state, validate each newly created
 * component before descending into it. Linux state requires local ext4. Return false when a Linux
 * directory is still missing after this check.
 */
export function checkStateFilesystem(
  path: string,
  os: string,
  create = false,
  filesystem = linuxMountType,
): boolean {
  if (os !== 'linux') {
    return true;
  }

  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (!isAbsolute(path) || parts.includes('..')) {
    throw new Error('State requires an absolute path without parent traversal: ' + path);
  }

  const leaf = join('/', ...parts);
  let parent = '/';
  for (const part of parts) {
    const directory = join(parent, part);
    let info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) {
      requireExt4(path, parent, filesystem);
      if (!create) {
        return false;
      }

      createDirectory(directory);
      info = lstatSync(directory);
    }

    if (info.isSymbolicLink() && directory !== leaf) {
      checkAncestorLink(directory, info, os, filesystem);
    } else {
      checkDirectory(directory, info, directory === leaf);
    }

    parent = directory;
  }

  checkOpenedDirectory(path, parent, filesystem);
  return true;
}

/**
 * Check a Linux state file including its own mount, which may differ from its parent's mount.
 * Return false when its trusted directory or the file is missing. Refuse unsafe types, ownership,
 * permissions, and mounts.
 */
export function checkStateFile(path: string, os: string): boolean {
  if (os !== 'linux') {
    return true;
  }

  if (!checkStateFilesystem(dirname(path), os)) {
    return false;
  }

  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    return false;
  }

  if (!info.isFile()) {
    throw notRegularStateFile(path);
  }

  let descriptor: number;
  try {
    descriptor = openSync(path, STATE_OPEN_FLAGS);
  } catch (error) {
    // SQLite may remove a sidecar between lstat and open.
    if (isErrno(error, 'ENOENT')) {
      return false;
    }

    throw error;
  }

  try {
    checkOpenStateFile(path, os, descriptor);
  } finally {
    closeSync(descriptor);
  }

  return true;
}

/**
 * Stat an already opened state file. It must be regular and, on Linux, on ext4 and safe from other
 * writers. Throws on violations. Callers must validate the parent and open with O_NOFOLLOW.
 */
export function checkOpenStateFile(path: string, os: string, descriptor: number): Stats {
  const info = fstatSync(descriptor);
  if (!info.isFile()) {
    throw notRegularStateFile(path);
  }

  if (os === 'linux') {
    const uid = process.geteuid?.();
    if ((info.uid !== 0 && info.uid !== uid) || hasOtherWriters(info.mode)) {
      throw new Error(path + ' must be a file owned by you or root and safe from other writers.');
    }

    requireExt4(path, path, linuxMountType, descriptor);
  }

  return info;
}

/**
 * Check metadata and mount identity on the same opened state directory.
 */
function checkOpenedDirectory(
  path: string,
  directory: string,
  filesystem: typeof linuxMountType,
): void {
  const descriptor = openSync(directory, STATE_DIRECTORY_FLAGS);
  try {
    checkDirectory(directory, fstatSync(descriptor), true);
    requireExt4(path, directory, filesystem, descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Name the path when it does not supply a regular file.
 */
function notRegularStateFile(path: string): Error {
  return new Error('Expected a regular state file at ' + path);
}

/**
 * A concurrent creator must pass the same checks as an existing directory.
 */
function createDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) {
      throw error;
    }
  }
}

/**
 * Recognize an expected filesystem error without suppressing unrelated failures.
 */
function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/**
 * Sticky directories prevent other writers from removing or replacing a root- or account-owned
 * child. Each child is checked independently. State itself cannot be a shared sticky directory.
 */
function checkDirectory(directory: string, info: Stats, leaf: boolean): void {
  const uid = process.geteuid?.();
  const owned = info.uid === 0 || info.uid === uid;
  const stickyParent = !leaf && info.uid === 0 && (info.mode & 0o1000) !== 0;
  if (!info.isDirectory() || !owned || (!stickyParent && hasOtherWriters(info.mode))) {
    throw new Error(
      directory + ' must be a directory owned by you or root and safe from other writers.',
    );
  }
}

/**
 * An ancestor such as a home directory may be a link (for example /home -> /data/home). It is
 * accepted only when you or root own the link, so nobody else can retarget it inside its already
 * checked parent, and when its resolved target passes the same checks as any state directory.
 */
function checkAncestorLink(
  directory: string,
  info: Stats,
  os: string,
  filesystem: typeof linuxMountType,
): void {
  const uid = process.geteuid?.();
  if (info.uid !== 0 && info.uid !== uid) {
    throw new Error(directory + ' is a link that must be owned by you or root.');
  }

  let target: string;
  try {
    target = realpathSync(directory);
  } catch {
    throw new Error(directory + ' is a link whose target cannot be resolved.');
  }

  if (!checkStateFilesystem(target, os, false, filesystem)) {
    throw new Error(directory + ' is a link whose target is missing.');
  }
}

/**
 * Include the requested operand and the actual mount checked in the refusal.
 */
function requireExt4(
  path: string,
  directory: string,
  filesystem: typeof linuxMountType,
  descriptor?: number,
): void {
  let type = 'unknown';
  try {
    type =
      descriptor !== undefined && filesystem === linuxMountType
        ? linuxDescriptorMountType(descriptor)
        : filesystem(directory);
  } catch {
    // A missing procfs or an unreadable mount table cannot attest the filesystem type.
  }

  if (type !== 'ext4') {
    throw new Error(
      'State at ' + path + ' requires local ext4. Found ' + type + ' at ' + directory + '.',
    );
  }
}
