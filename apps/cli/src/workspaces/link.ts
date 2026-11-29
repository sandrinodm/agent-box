import type { Repository } from '@agent-box/git';

import { hasCommit, objectFormat } from '@agent-box/git';
import { escapeOutput } from '@agent-box/smolvm';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import type { Workspace } from '../boxes/host.ts';
import type { Lock } from '../lock.ts';
import type { RegisteredWorkspace, WorkspaceRecord } from './registry.ts';

import { countArchivedBoxes, listBoxAddresses, listBoxes } from '../boxes/state.ts';
import { CliError } from '../output/cli-error.ts';
import { hexPrefix, isUuid } from './identity.ts';
import { markerDirectory, readMarker, replaceMarkerAndPublish, writeMarker } from './marker.ts';
import { findWorkspace, listWorkspaces, relocateWorkspace } from './registry.ts';

/**
 * Hex digits of a workspace id shown to users and accepted as a short id.
 */
export const SHORT_ID_LENGTH = 8;

/**
 * A short id as typed by a user: the first hex digits of a workspace id.
 */
const SHORT_ID_PATTERN = /^[a-f0-9]{8}$/u;

/**
 * How the folder a workspace records relates to it now: its marker holds the workspace id (`ok`),
 * the folder is gone (`missing-folder`), or its marker is missing, invalid or holds another id
 * (`id-differs`).
 */
export type FolderStatus = 'ok' | 'missing-folder' | 'id-differs';

/**
 * The live and archived box counts of a workspace.
 */
export type BoxCounts = {
  /**
   * Boxes with a `box.json` in `boxes/`, including ones that cannot be decoded.
   */
  live: number;

  /**
   * Boxes moved to `archive/` by `abx rm`.
   */
  archived: number;
};

/**
 * What `link` and `new` accept besides the current folder.
 */
export type WorkspaceChangeOptions = {
  /**
   * Overrides the refusal that protects another folder's claim to the workspace.
   */
  force: boolean;
};

/**
 * What `linkWorkspace` links: the current folder and the registered workspace it should join.
 */
export type LinkRequest = WorkspaceChangeOptions & {
  /**
   * The current folder, as resolved with its guards applied.
   */
  workspace: Workspace;

  /**
   * The registered workspace, as found by `findLinkTarget`.
   */
  target: RegisteredWorkspace;
};

/**
 * The outcome of `linkWorkspace`. `previous` is the id the folder's marker held before, if any.
 */
export type LinkedWorkspace = RegisteredWorkspace & {
  previous: string | undefined;
};

/**
 * The outcome of `newWorkspace`. `previous` is the workspace the folder's marker held before, with
 * its record when it is registered.
 */
export type NewWorkspace = {
  /**
   * The fresh id the folder's marker now holds.
   */
  id: string;

  /**
   * The id the marker held before, and its record when that workspace is registered.
   */
  previous: { id: string; record: WorkspaceRecord | undefined } | undefined;
};

/**
 * Finds the registered workspace a user named, trying in order: the full id, the first 8 hex digits
 * of the id, the name of its directory below the home, its recorded folder, then its name. Damaged
 * registry entries are never matched. Throws when nothing matches, or when a short id or a name
 * matches more than one workspace, listing the candidates.
 */
export const findLinkTarget = (home: string, target: string): RegisteredWorkspace => {
  const workspaces = listWorkspaces(home).flatMap((entry) => ('record' in entry ? [entry] : []));
  const path = canonicalTarget(target);
  const matchers: Array<(entry: RegisteredWorkspace) => boolean> = [
    ({ record }) => isUuid(target) && record.id === target,
    ({ record }) => SHORT_ID_PATTERN.test(target) && shortId(record.id) === target,
    ({ directory }) => basename(directory) === target,
    ({ record }) => record.path === path,
    ({ record }) => record.name === target,
  ];
  for (const matches of matchers) {
    const found = workspaces.filter(matches);
    if (found.length > 1) {
      throw ambiguousTarget(target, found);
    }

    const [match] = found;
    if (match) {
      return match;
    }
  }

  throw unknownTarget(target);
};

/**
 * Gives the current folder the marker of a registered workspace and records the folder as its path,
 * so its boxes are reachable from here. Box directories never move. Validates before writing the
 * marker, again inside the marker lock, and again inside the registry lock. Holds the marker lock
 * until the registry update or rollback finishes, so no competing marker writer can intervene.
 */
export const linkWorkspace = (home: string, lock: Lock, request: LinkRequest): LinkedWorkspace => {
  const { workspace, target, ...options } = request;
  const { id } = target.record;
  const identity = {
    id,
    kind: workspace.kind,
    name: basename(workspace.path),
    path: workspace.path,
  };
  const observed = readMarker(workspace.markerDirectory);
  checkLink(home, workspace, target.record, { ...options, current: observed });
  return replaceMarkerAndPublish(workspace.markerDirectory, id, lock, {
    check: (current) => {
      const record = findWorkspace(home, id)?.record;
      if (!record) {
        throw missingTarget(id);
      }

      checkLink(home, workspace, record, { ...options, current });
    },
    publish: (previous) => {
      const linked = relocateWorkspace(home, lock, identity, (record) => {
        checkLink(home, workspace, record, { ...options, current: previous });
      });
      return { ...linked, previous };
    },
  });
};

/**
 * Gives the current folder a fresh workspace id. Registration waits for the first box. Without
 * `force`, refuses when the registry records this folder as the owner of the workspace its marker
 * names and that workspace has live boxes, since they would be unreachable from here. Validates
 * again inside the marker lock.
 */
export const newWorkspace = (
  home: string,
  lock: Lock,
  workspace: Workspace,
  options: WorkspaceChangeOptions,
): NewWorkspace => {
  const id = randomUUID();
  let previous: string | undefined;
  /**
   * Remembers the marker found inside the lock, and refuses for an owner with live boxes.
   */
  const check = (current: string | undefined): void => {
    previous = current;
    if (!options.force) {
      checkNew(home, workspace, current);
    }
  };
  check(readMarker(workspace.markerDirectory));
  writeMarker(workspace.markerDirectory, id, lock, { replace: true, check });
  if (previous === undefined) {
    return { id, previous: undefined };
  }

  return { id, previous: { id: previous, record: findWorkspace(home, previous)?.record } };
};

/**
 * Reports how a recorded folder relates to its workspace now. Never throws: an unreadable marker
 * counts as one that holds another id.
 */
export const folderStatus = (record: WorkspaceRecord): FolderStatus => {
  if (!pathExists(record.path)) {
    return 'missing-folder';
  }

  return markerId(record) === record.id ? 'ok' : 'id-differs';
};

/**
 * Counts the live boxes of a workspace, including ones whose `box.json` cannot be decoded.
 */
export const countLiveBoxes = (home: string, id: string): number =>
  listBoxAddresses(home, id).length;

/**
 * Counts the live and archived boxes of a workspace. An unregistered id has none.
 */
export const countBoxes = (home: string, id: string): BoxCounts => ({
  live: countLiveBoxes(home, id),
  archived: countArchivedBoxes(home, id),
});

/**
 * Returns the first 8 hex digits of a workspace id.
 */
export const shortId = (id: string): string => hexPrefix(id, SHORT_ID_LENGTH);

/**
 * Throws when the current folder must not take over a workspace: the kinds differ; the folder's
 * marker names another workspace that still has live boxes; in Git, a live box's base is not a
 * commit of this repository or belongs to another object format; or, without `force`, the recorded
 * folder still exists and its marker still holds the id.
 */
const checkLink = (
  home: string,
  workspace: Workspace,
  record: WorkspaceRecord,
  options: WorkspaceChangeOptions & { current: string | undefined },
): void => {
  if (record.kind !== workspace.kind) {
    throw kindMismatch(workspace, record);
  }

  const { current } = options;
  if (current !== undefined && current !== record.id) {
    const live = countLiveBoxes(home, current);
    if (live > 0) {
      throw currentHasBoxes(workspace, current, live);
    }
  }

  if (workspace.repo !== null) {
    checkBases(workspace.repo, home, record);
  }

  const elsewhere = record.path !== workspace.path && markerId(record) === record.id;
  if (elsewhere && !options.force) {
    throw recordedFolderInUse(record);
  }
};

/**
 * Throws when a live box of a Git workspace starts from a commit this repository does not have.
 */
const checkBases = (repo: Repository, home: string, record: WorkspaceRecord): void => {
  for (const box of listBoxes(home, record.id)) {
    if (box.base === null) {
      continue;
    }

    if (objectFormat(box.base) !== repo.format) {
      throw otherObjectFormat(repo, box.name);
    }

    if (!hasCommit(repo, box.base)) {
      throw missingBase(repo, box.name, box.base);
    }
  }
};

/**
 * Throws when this folder owns the workspace its marker names and that workspace has live boxes.
 */
const checkNew = (home: string, workspace: Workspace, current: string | undefined): void => {
  if (current === undefined) {
    return;
  }

  const record = findWorkspace(home, current)?.record;
  if (record?.path !== workspace.path) {
    return;
  }

  const live = countLiveBoxes(home, current);
  if (live > 0) {
    throw ownerHasBoxes(record, live);
  }
};

/**
 * Reads the id in the marker of a recorded folder. A missing or unreadable marker has none.
 */
const markerId = (record: WorkspaceRecord): string | undefined => {
  try {
    return readMarker(markerDirectory(record.kind, record.path));
  } catch {
    return undefined;
  }
};

/**
 * Resolves a target as a folder path through the deepest ancestor that exists, so a recorded folder
 * that was moved away still matches the spelling the registry canonicalised.
 */
const canonicalTarget = (target: string): string => {
  const absolute = resolve(target);
  const missing: Array<string> = [];
  let existing = absolute;
  while (!pathExists(existing) && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }

  try {
    return join(realpathSync(existing), ...missing);
  } catch {
    return absolute;
  }
};

/**
 * Reports whether anything exists at a path, following links.
 */
const pathExists = (path: string): boolean => {
  try {
    realpathSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Describes a workspace for a list of candidates: name, short id and folder.
 */
const describeWorkspace = ({ record }: RegisteredWorkspace): string =>
  `${escapeOutput(record.name)} (${shortId(record.id)}, ${escapeOutput(record.path)})`;

/**
 * The refusal for a target that names no registered workspace.
 */
const unknownTarget = (target: string): Error =>
  new Error(
    `No workspace matches ${escapeOutput(target)}. ` +
      'Run abx workspace ls to see the registered workspaces.',
  );

/**
 * The refusal for a target that names several workspaces.
 */
const ambiguousTarget = (target: string, candidates: Array<RegisteredWorkspace>): Error =>
  new Error(
    `${escapeOutput(target)} matches more than one workspace: ` +
      `${candidates.map(describeWorkspace).join(', ')}. Use the id instead.`,
  );

/**
 * The refusal for a target that left the registry while linking.
 */
const missingTarget = (id: string): Error =>
  new Error(`The workspace ${shortId(id)} is no longer registered.`);

/**
 * The refusal for linking a Git repository to a scratch workspace or the other way round.
 */
const kindMismatch = (workspace: Workspace, record: WorkspaceRecord): Error => {
  const folder = workspace.kind === 'git' ? 'a Git repository' : 'a scratch folder';
  const target = record.kind === 'git' ? 'a Git repository' : 'a scratch folder';
  const hint = record.kind === 'scratch' ? ' Pass --no-git to link a scratch workspace.' : '';
  return new CliError(
    'workspace-conflict',
    `${escapeOutput(workspace.path)} is ${folder}, but workspace ${shortId(record.id)} ` +
      `belongs to ${target}.${hint}`,
  );
};

/**
 * The refusal for replacing a marker whose workspace still has live boxes.
 */
const currentHasBoxes = (workspace: Workspace, current: string, live: number): Error =>
  new CliError(
    'workspace-conflict',
    `${escapeOutput(workspace.path)} already belongs to workspace ${shortId(current)}, which ` +
      `has ${live} live ${boxNoun(live)}. Remove them with abx rm first, so they are not lost.`,
  );

/**
 * The refusal for a box whose base commit comes from another object format.
 */
const otherObjectFormat = (repo: Repository, box: string): Error =>
  new CliError(
    'workspace-conflict',
    `Box ${escapeOutput(box)} was created from a repository with another object format than ` +
      `this ${repo.format} repository. Link the workspace from the repository it came from.`,
  );

/**
 * The refusal for a box whose base commit this repository does not have.
 */
const missingBase = (repo: Repository, box: string, base: string): Error =>
  new CliError(
    'workspace-conflict',
    `Box ${escapeOutput(box)} starts from commit ${base}, which ${escapeOutput(repo.root)} does ` +
      'not have. Link the workspace from the repository it came from, or fetch that commit first.',
  );

/**
 * The refusal for taking a workspace whose recorded folder still carries its marker.
 */
const recordedFolderInUse = (record: WorkspaceRecord): Error =>
  new CliError(
    'workspace-conflict',
    `Workspace ${shortId(record.id)} is still used by ${escapeOutput(record.path)}. ` +
      'Pass --force to move it here; that folder then looks like a copy.',
  );

/**
 * The refusal for replacing the marker of the folder that owns live boxes.
 */
const ownerHasBoxes = (record: WorkspaceRecord, live: number): Error =>
  new CliError(
    'workspace-conflict',
    `This folder owns workspace ${shortId(record.id)}, which has ${live} live ${boxNoun(live)}. ` +
      'A new workspace would leave them unreachable from here. Pass --force to continue; ' +
      `abx workspace link ${shortId(record.id)} brings them back.`,
  );

/**
 * Names one box or several.
 */
const boxNoun = (count: number): string => (count === 1 ? 'box' : 'boxes');
