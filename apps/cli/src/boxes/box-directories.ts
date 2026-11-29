import type { Stats } from 'node:fs';

import { escapeOutput } from '@agent-box/smolvm';
import { lstatSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isMissingFile, makePrivateDirectory, syncDirectory } from '../private-files.ts';
import { validateBoxName } from './names.ts';

/**
 * The directory of a workspace that holds one directory per live box.
 */
export const BOXES_DIRECTORY = 'boxes';

/**
 * The directory of a workspace that `rm` moves box directories into.
 */
export const ARCHIVE_DIRECTORY = 'archive';

/**
 * The record inside a box directory. A box is live exactly when its directory in `boxes/` has one.
 */
export const BOX_FILE = 'box.json';

/**
 * The directory inside a box directory that is shared with the guest.
 */
export const TRANSCRIPTS_DIRECTORY = 'transcripts';

/**
 * The fixed suffix of a box directory name: a dash and the first 8 hex digits of the box id.
 */
export const BOX_SUFFIX = /^-[a-f0-9]{8}$/u;

/**
 * The length of a box directory name's suffix.
 */
export const BOX_SUFFIX_LENGTH = 9;

/**
 * One directory below `boxes/` whose name is a valid box name and an 8-digit id suffix. `live` is
 * true when it holds a `box.json`.
 */
export type BoxEntry = {
  /**
   * The absolute path of the box directory.
   */
  directory: string;

  /**
   * The box name: the directory name without its suffix.
   */
  name: string;

  /**
   * Whether the directory holds a `box.json`.
   */
  live: boolean;
};

/**
 * Reads the box directories of a workspace. Entries that are not directories, or whose names do not
 * have the box directory form, are ignored. Throws when `boxes/` itself is a link or a file.
 */
export const boxEntries = (workspace: string): Array<BoxEntry> => {
  const boxes = join(workspace, BOXES_DIRECTORY);
  const info = lstatOrUndefined(boxes);
  if (info !== undefined && !info.isDirectory()) {
    throw new Error(`${escapeOutput(boxes)} must be a directory, not a link or a file.`);
  }

  return readEntries(boxes).flatMap((entry) => {
    const name = boxNameOf(entry);
    const directory = join(boxes, entry);
    if (name === undefined || !lstatOrUndefined(directory)?.isDirectory()) {
      return [];
    }

    return [{ directory, name, live: pathExists(join(directory, BOX_FILE)) }];
  });
};

/**
 * Returns the box name of a box directory name, or undefined when it does not have that form.
 */
export const boxNameOf = (entry: string): string | undefined => {
  if (entry.length <= BOX_SUFFIX_LENGTH || !BOX_SUFFIX.test(entry.slice(-BOX_SUFFIX_LENGTH))) {
    return undefined;
  }

  const name = entry.slice(0, -BOX_SUFFIX_LENGTH);
  try {
    return validateBoxName(name);
  } catch {
    return undefined;
  }
};

/**
 * Removes a box directory that holds nothing but an empty `transcripts/`. Returns false, leaving it
 * in place, when anything else is there or either entry is not a plain directory.
 */
export const removeEmptyBoxDirectory = (directory: string): boolean => {
  try {
    rmdirSync(join(directory, TRANSCRIPTS_DIRECTORY));
  } catch (error) {
    if (!isMissingFile(error)) {
      return false;
    }
  }

  try {
    rmdirSync(directory);
    syncDirectory(dirname(directory));
    return true;
  } catch {
    return false;
  }
};

/**
 * Renames a directory into the workspace's `archive/` under the first free name and syncs both
 * parents. Returns the new path.
 */
export const moveToArchive = (
  workspace: string,
  source: string,
  names: ReadonlyArray<string>,
): string => {
  const archive = join(workspace, ARCHIVE_DIRECTORY);
  makePrivateDirectory(archive);
  syncDirectory(workspace);
  const target = names.map((name) => join(archive, name)).find((path) => !pathExists(path));
  if (target === undefined) {
    throw new Error(`Could not find a free name for ${escapeOutput(source)} in the archive.`);
  }

  renameSync(source, target);
  syncDirectory(dirname(source));
  syncDirectory(archive);
  return target;
};

/**
 * Lists a directory, treating a missing one as empty.
 */
export const readEntries = (directory: string): Array<string> => {
  try {
    return readdirSync(directory).toSorted();
  } catch (error) {
    if (isMissingFile(error)) {
      return [];
    }

    throw error;
  }
};

/**
 * Returns the `lstat` of a path, or undefined when nothing is there or it cannot be read.
 */
export const lstatOrUndefined = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

/**
 * Reports whether anything, including a dangling link, exists at a path.
 */
export const pathExists = (path: string): boolean => lstatOrUndefined(path) !== undefined;

/**
 * Reports whether a path is a regular file, not following a link.
 */
export const isRegularFile = (path: string): boolean => lstatOrUndefined(path)?.isFile() ?? false;
