import { isRecord, parseJson } from '@agent-box/agent-api';
import { escapeOutput } from '@agent-box/smolvm';
import { lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';

import type { Lock } from '../lock.ts';
import type { WorkspaceKind } from './identity.ts';

import { lockPath } from '../home.ts';
import { withLock } from '../lock.ts';
import { CliError } from '../output/cli-error.ts';
import {
  assertPrivateDirectory,
  GROUP_OR_OTHER_ACCESS,
  isMissingFile,
  makePrivateDirectory,
  readPrivateFile,
  writePrivateFile,
} from '../private-files.ts';
import { hexPrefix, isUuid } from './identity.ts';
import { markerDirectory, readMarker } from './marker.ts';

/**
 * The directory below the home that holds one directory per workspace.
 */
const WORKSPACES_DIRECTORY = 'workspaces';

/**
 * The record inside each workspace directory.
 */
const RECORD_FILE = 'workspace.json';

/**
 * The lock held by every write of any `workspace.json` and every creation of a workspace directory.
 */
const REGISTRY_LOCK = 'workspaces.lock';

/**
 * The record format this binary reads and writes.
 */
const RECORD_VERSION = 1;

/**
 * Largest accepted record. A valid one is well under a kilobyte.
 */
const MAX_RECORD_BYTES = 16_384;

/**
 * Longest slug in a workspace directory name.
 */
const MAX_SLUG_LENGTH = 40;

/**
 * The slug of a name that has no letters or digits.
 */
const FALLBACK_SLUG = 'workspace';

/**
 * Runs of characters that cannot appear in a slug.
 */
const NON_SLUG_CHARACTERS = /[^a-z0-9]+/gu;

/**
 * Dashes at either end of a slug.
 */
const EDGE_DASHES = /^-+|-+$/gu;

/**
 * Hex digits of the id in a directory name: 8 normally, 12 when that name is taken, then all 32.
 */
const SUFFIX_LENGTHS = [8, 12, 32] as const;

/**
 * Directories that hold box state. A workspace directory with either one is never reclaimed.
 */
const BOX_DIRECTORIES = ['boxes', 'archive'] as const;

/**
 * The exact keys of a record, in the order they are written.
 */
const RECORD_KEYS = ['version', 'id', 'kind', 'name', 'path', 'lastUsed'] as const;

/**
 * An ISO 8601 UTC timestamp as written by `Date.prototype.toISOString`.
 */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * The registry entry of one workspace. `path` is the folder that holds the marker's directory and
 * `name` its basename; `lastUsed` is the time a box in it was last created or launched.
 */
export type WorkspaceRecord = {
  /**
   * The record format, always 1.
   */
  version: typeof RECORD_VERSION;

  /**
   * The lowercase UUID the workspace's marker holds.
   */
  id: string;

  /**
   * Whether the folder is a Git repository or a scratch folder.
   */
  kind: WorkspaceKind;

  /**
   * The basename of `path`.
   */
  name: string;

  /**
   * The absolute, normalized folder that holds the marker directory.
   */
  path: string;

  /**
   * An ISO 8601 UTC timestamp.
   */
  lastUsed: string;
};

/**
 * What the current invocation knows about its workspace: the marker's id and the folder it found.
 */
export type WorkspaceIdentity = Pick<WorkspaceRecord, 'id' | 'kind' | 'name' | 'path'>;

/**
 * A workspace directory below the home and its record.
 */
export type RegisteredWorkspace = {
  /**
   * The workspace directory, `<home>/workspaces/<slug>-<id prefix>`.
   */
  directory: string;

  /**
   * The record read from or written to its `workspace.json`.
   */
  record: WorkspaceRecord;
};

/**
 * A registered workspace after a resolve. `copiedFrom` is set when the folder looks like a copy:
 * the recorded folder still exists and its marker holds the same id, so the record keeps naming the
 * recorded folder.
 */
export type ResolvedWorkspace = RegisteredWorkspace & {
  copiedFrom?: string | undefined;
};

/**
 * One entry of a registry listing: a readable record, or a damaged directory and why.
 */
export type ListedWorkspace = RegisteredWorkspace | { directory: string; error: string };

/**
 * What a workspace directory holds: a valid record, nothing (a crashed creation), or something that
 * must be preserved.
 */
type DirectoryState =
  | { kind: 'record'; record: WorkspaceRecord }
  | { kind: 'empty' }
  | { kind: 'damaged' };

/**
 * Turns a folder name into the slug of a workspace directory name: lowercase, every run of other
 * characters than `a-z` and `0-9` replaced by one dash, no dash at either end, at most 40
 * characters, and `workspace` when nothing is left.
 */
export const workspaceSlug = (name: string): string => {
  const slug = name
    .toLowerCase()
    .replaceAll(NON_SLUG_CHARACTERS, '-')
    .replaceAll(EDGE_DASHES, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replaceAll(EDGE_DASHES, '');
  return slug === '' ? FALLBACK_SLUG : slug;
};

/**
 * Finds a workspace by its full id, reading the record of every workspace directory. The directory
 * name is a label and is never parsed. Returns undefined when no record holds the id. Throws when
 * two records hold it, or when none does and a damaged directory whose name carries the id may be
 * the one: both are preserved for the user to inspect.
 */
export const findWorkspace = (home: string, id: string): RegisteredWorkspace | undefined => {
  const entries = scanWorkspaces(home);
  const matches = entries.flatMap(({ directory, state }) =>
    state.kind === 'record' && state.record.id === id ? [{ directory, record: state.record }] : [],
  );
  if (matches.length > 1) {
    throw duplicateWorkspace(matches.map(({ directory }) => directory));
  }

  const [match] = matches;
  if (match) {
    return match;
  }

  const damaged = entries.find(
    ({ directory, state }) => state.kind === 'damaged' && carriesId(directory, id),
  );
  if (damaged) {
    throw damagedWorkspace(damaged.directory);
  }

  return undefined;
};

/**
 * Registers a workspace, or refreshes the record that holds its id, and records it as used now.
 * Called only when a box is created or launched. Creates the workspace directory as `<slug>-<first
 * 8 hex of the id>`, falling back to 12 and then 32 hex digits when the name is taken, and reclaims
 * a directory left empty by a crashed creation. Throws when the id is registered under the other
 * kind.
 */
export const ensureWorkspace = (
  home: string,
  lock: Lock,
  identity: WorkspaceIdentity,
): ResolvedWorkspace => {
  checkIdentity(identity);
  return withRegistryLock(home, lock, (): ResolvedWorkspace => {
    const now = new Date().toISOString();
    const found = findWorkspace(home, identity.id);
    if (!found) {
      return createWorkspace(home, { version: RECORD_VERSION, ...identity, lastUsed: now });
    }

    const { record, copiedFrom } = refreshedRecord(found.record, identity);
    writeRecord(found.directory, { ...record, lastUsed: now });
    return { directory: found.directory, record: { ...record, lastUsed: now }, copiedFrom };
  });
};

/**
 * Refreshes the `name` and `path` of a registered workspace without creating one or changing
 * `lastUsed`. Returns undefined when the id is not registered. Writes only when a field changed.
 * Throws when the id is registered under the other kind.
 */
export const refreshWorkspace = (
  home: string,
  lock: Lock,
  identity: WorkspaceIdentity,
): ResolvedWorkspace | undefined => {
  checkIdentity(identity);
  const found = findWorkspace(home, identity.id);
  if (!found) {
    return undefined;
  }

  const refreshed = refreshedRecord(found.record, identity);
  if (sameRecord(refreshed.record, found.record)) {
    return { ...found, copiedFrom: refreshed.copiedFrom };
  }

  return withRegistryLock(home, lock, () => {
    // Another process may have changed or removed the record since the first read.
    const current = findWorkspace(home, identity.id);
    if (!current) {
      return undefined;
    }

    const { record, copiedFrom } = refreshedRecord(current.record, identity);
    writeRecord(current.directory, record);
    return { directory: current.directory, record, copiedFrom };
  });
};

/**
 * Records that a box of a registered workspace was used now. Does nothing for an unregistered id.
 */
export const touchWorkspace = (home: string, lock: Lock, id: string): void => {
  withRegistryLock(home, lock, () => {
    const found = findWorkspace(home, id);
    if (found) {
      writeRecord(found.directory, { ...found.record, lastUsed: new Date().toISOString() });
    }
  });
};

/**
 * Points a registered workspace at another folder: under the registry lock, re-reads the record by
 * its full id, runs `check` on it, then writes the identity's `name` and `path`, keeping
 * `lastUsed`. Writes nothing when they are unchanged. Throws when the id is not registered, when it
 * is registered under the other kind, or whatever `check` throws. The caller holds the marker
 * lock.
 */
export const relocateWorkspace = (
  home: string,
  lock: Lock,
  identity: WorkspaceIdentity,
  check: (record: WorkspaceRecord) => void,
): RegisteredWorkspace => {
  checkIdentity(identity);
  return withRegistryLock(home, lock, () => {
    const found = findWorkspace(home, identity.id);
    if (!found) {
      throw unregisteredWorkspace(identity.id);
    }

    if (found.record.kind !== identity.kind) {
      throw otherKind(identity);
    }

    check(found.record);
    const record = { ...found.record, name: identity.name, path: identity.path };
    if (!sameRecord(record, found.record)) {
      writeRecord(found.directory, record);
    }

    return { directory: found.directory, record };
  });
};

/**
 * A record after the refresh rule, and the recorded folder when the current one looks like a copy.
 */
type RefreshedRecord = Omit<ResolvedWorkspace, 'directory'>;

/**
 * Lists every workspace directory, sorted by directory name. A damaged directory is listed with an
 * error instead of failing the listing; a directory left empty by a crashed creation is skipped.
 */
export const listWorkspaces = (home: string): Array<ListedWorkspace> => {
  return scanWorkspaces(home).flatMap(({ directory, state }): Array<ListedWorkspace> => {
    if (state.kind === 'record') {
      return [{ directory, record: state.record }];
    }

    if (state.kind === 'damaged') {
      return [{ directory, error: damagedWorkspace(directory).message }];
    }

    return [];
  });
};

/**
 * Reads every directory below `<home>/workspaces`. A missing registry is empty.
 */
const scanWorkspaces = (home: string): Array<{ directory: string; state: DirectoryState }> => {
  const root = join(home, WORKSPACES_DIRECTORY);
  let names: Array<string>;
  try {
    names = readdirSync(root);
  } catch (error) {
    if (isMissingFile(error)) {
      return [];
    }

    throw error;
  }

  return names.toSorted().map((name) => {
    const directory = join(root, name);
    return { directory, state: readDirectoryState(directory) };
  });
};

/**
 * Classifies one workspace directory. A directory without a record is empty, and reclaimable, only
 * when it holds no box state; any unsafe or unreadable entry is damaged.
 */
const readDirectoryState = (directory: string): DirectoryState => {
  try {
    assertPrivateDirectory(directory);
    const content = readPrivateFile(join(directory, RECORD_FILE), {
      maxBytes: MAX_RECORD_BYTES,
      forbiddenMode: GROUP_OR_OTHER_ACCESS,
      singleLink: true,
    });
    if (content !== undefined) {
      const record = parseRecord(content);
      return record ? { kind: 'record', record } : { kind: 'damaged' };
    }
  } catch {
    return { kind: 'damaged' };
  }

  return BOX_DIRECTORIES.some((name) => pathExists(join(directory, name)))
    ? { kind: 'damaged' }
    : { kind: 'empty' };
};

/**
 * Decodes a record with exactly the expected keys and valid values. Returns undefined otherwise.
 */
const parseRecord = (content: string): WorkspaceRecord | undefined => {
  const value: unknown = parseJson(content);
  if (!isRecord(value)) {
    return undefined;
  }

  const keys = Object.keys(value);
  if (keys.length !== RECORD_KEYS.length || !RECORD_KEYS.every((key) => keys.includes(key))) {
    return undefined;
  }

  const { version, id, kind, name, path, lastUsed } = value;
  const valid =
    version === RECORD_VERSION &&
    isUuid(id) &&
    isKind(kind) &&
    isName(name) &&
    isFolderPath(path) &&
    typeof lastUsed === 'string' &&
    TIMESTAMP_PATTERN.test(lastUsed);
  return valid ? { version, id, kind, name, path, lastUsed } : undefined;
};

/**
 * Creates the directory of a new workspace and writes its record, under the registry lock.
 */
const createWorkspace = (home: string, record: WorkspaceRecord): ResolvedWorkspace => {
  const root = join(home, WORKSPACES_DIRECTORY);
  makePrivateDirectory(root);
  const slug = workspaceSlug(record.name);
  for (const length of SUFFIX_LENGTHS) {
    const directory = join(root, `${slug}-${hexPrefix(record.id, length)}`);
    if (claimDirectory(directory)) {
      writeRecord(directory, record);
      return { directory, record };
    }
  }

  throw new Error(`Could not create a workspace directory in ${escapeOutput(root)}.`);
};

/**
 * Creates a workspace directory, or takes over one left empty by a crashed creation. Returns false
 * when the name is used by another workspace or by a damaged directory.
 */
const claimDirectory = (directory: string): boolean => {
  if (!pathExists(directory)) {
    makePrivateDirectory(directory);
    return true;
  }

  return readDirectoryState(directory).kind === 'empty';
};

/**
 * Applies the current name and path to a record, unless the folder looks like a copy of the
 * recorded one. Compares marker locations, so linked worktrees of one repository never look like
 * copies.
 */
const refreshedRecord = (record: WorkspaceRecord, identity: WorkspaceIdentity): RefreshedRecord => {
  if (record.kind !== identity.kind) {
    throw otherKind(identity);
  }

  if (record.path === identity.path) {
    return { record: { ...record, name: identity.name } };
  }

  if (markerHolds(record, record.id)) {
    return { record, copiedFrom: record.path };
  }

  return { record: { ...record, name: identity.name, path: identity.path } };
};

/**
 * Reports whether the marker of a recorded folder still holds an id. A missing or unreadable marker
 * does not.
 */
const markerHolds = (record: WorkspaceRecord, id: string): boolean => {
  try {
    return readMarker(markerDirectory(record.kind, record.path)) === id;
  } catch {
    return false;
  }
};

/**
 * Writes a record durably. The caller holds the registry lock.
 */
const writeRecord = (directory: string, record: WorkspaceRecord): void => {
  const ordered = Object.fromEntries(RECORD_KEYS.map((key) => [key, record[key]]));
  writePrivateFile(join(directory, RECORD_FILE), `${JSON.stringify(ordered, null, 2)}\n`, {
    durable: true,
  });
};

/**
 * Runs an action under `<home>/locks/workspaces.lock`.
 */
const withRegistryLock = <T>(home: string, lock: Lock, action: () => T): T =>
  withLock(lock, lockPath(home, REGISTRY_LOCK), action);

/**
 * Rejects an identity that could not have come from a marker and a canonical folder.
 */
const checkIdentity = (identity: WorkspaceIdentity): void => {
  const valid = isUuid(identity.id) && isName(identity.name) && isFolderPath(identity.path);
  if (!valid) {
    throw new Error('Invalid workspace identity.');
  }
};

/**
 * Reports whether two records hold the same values.
 */
const sameRecord = (left: WorkspaceRecord, right: WorkspaceRecord): boolean =>
  RECORD_KEYS.every((key) => left[key] === right[key]);

/**
 * Reports whether a directory name ends with one of the id suffixes this registry writes.
 */
const carriesId = (directory: string, id: string): boolean =>
  SUFFIX_LENGTHS.some((length) => directory.endsWith(`-${hexPrefix(id, length)}`));

/**
 * Accepts a known workspace kind.
 */
const isKind = (value: unknown): value is WorkspaceKind => value === 'git' || value === 'scratch';

/**
 * Accepts a non-empty folder name.
 */
const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * Accepts an absolute path with no `.`, `..` or repeated separators.
 */
const isFolderPath = (value: unknown): value is string =>
  typeof value === 'string' && isAbsolute(value) && normalize(value) === value;

/**
 * Reports whether anything, including a dangling link, exists at a path.
 */
const pathExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * The refusal for an id held by more than one record.
 */
const duplicateWorkspace = (directories: Array<string>): Error =>
  new Error(
    `More than one workspace directory has the same id: ${directories.map(escapeOutput).join(', ')}. ` +
      'Both were preserved; remove the one you do not need.',
  );

/**
 * The refusal for a workspace directory whose record is missing or unreadable while it holds boxes.
 */
const damagedWorkspace = (directory: string): Error =>
  new Error(
    `${escapeOutput(directory)} has a missing or invalid workspace.json. ` +
      'It was preserved; repair or remove it.',
  );

/**
 * The refusal for an id that no workspace record holds.
 */
const unregisteredWorkspace = (id: string): Error =>
  new Error(`No registered workspace has the id ${escapeOutput(id)}.`);

/**
 * The refusal for a marker whose id is registered as another kind of workspace.
 */
const otherKind = (identity: WorkspaceIdentity): Error => {
  const registered = identity.kind === 'git' ? 'a scratch folder' : 'a Git repository';
  return new CliError(
    'workspace-conflict',
    `The workspace marker of ${escapeOutput(identity.path)} names ${registered}. ` +
      'Remove the marker to give this folder a new workspace.',
  );
};
