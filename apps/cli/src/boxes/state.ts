import type { AgentSelection } from '@agent-box/auth';
import type { NetworkPolicy } from '@agent-box/network';
import type { MachineBinding } from '@agent-box/smolvm';

import { validateProfileName } from '@agent-box/auth';
import { escapeOutput } from '@agent-box/smolvm';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { Lock } from '../lock.ts';
import type { Session } from '../sessions/session.types.ts';
import type { WorkspaceKind } from '../workspaces/identity.ts';

import { lockPath } from '../home.ts';
import { withLock } from '../lock.ts';
import { CliError } from '../output/cli-error.ts';
import {
  GROUP_OR_OTHER_ACCESS,
  isExistingFile,
  makePrivateDirectory,
  PRIVATE_DIRECTORY_MODE,
  readPrivateFile,
  syncDirectory,
  writePrivateFile,
} from '../private-files.ts';
import { hexPrefix, isUuid } from '../workspaces/identity.ts';
import { findWorkspace, listWorkspaces } from '../workspaces/registry.ts';
import {
  ARCHIVE_DIRECTORY,
  BOX_FILE,
  BOXES_DIRECTORY,
  boxEntries,
  isRegularFile,
  lstatOrUndefined,
  moveToArchive,
  pathExists,
  readEntries,
  removeEmptyBoxDirectory,
  TRANSCRIPTS_DIRECTORY,
} from './box-directories.ts';
import {
  decodeBase,
  decodeBoxJson,
  invalidState,
  parseId,
  parseWorkspaceId,
  STATE_VERSION,
} from './box-record.ts';
import { validateBoxName } from './names.ts';

/**
 * Hex digits of the box id in an archive directory name: 8 normally, more when that name is taken.
 */
const ARCHIVE_SUFFIX_LENGTHS = [8, 12, 32] as const;

/**
 * New ids tried when a box directory name is already used in `boxes/` or `archive/`.
 */
const MAX_ID_ATTEMPTS = 8;

/**
 * Largest accepted box record.
 */
const MAX_BOX_BYTES = 1_048_576;

/**
 * The identifier of a Git repository or a scratch folder: the UUID in its workspace marker.
 */
export type WorkspaceId = string;

/**
 * Host-owned state for a single immutable smolvm machine, stored as `box.json` in `<workspace
 * directory>/boxes/<name>-<first 8 hex of id>/`. `workspacePath` is the absolute repository root or
 * scratch directory the box was created from. `landed` is the guest commit most recently landed on
 * the host with abx land. `transcripts` is the canonical path of the `transcripts/` directory
 * inside the box directory, the one host directory shared with the guest.
 */
export type Box = {
  /**
   * Schema version of the serialized `box.json` record (currently `2`).
   */
  version: number;

  /**
   * Lowercase UUID uniquely identifying this box and its backing smolvm machine.
   */
  id: string;

  /**
   * Workspace UUID owning this box.
   */
  workspaceId: WorkspaceId;

  /**
   * Validated box name unique among live boxes in the workspace.
   */
  name: string;

  /**
   * Absolute path of the Git repository root or scratch folder the box was created from.
   */
  workspacePath: string;

  /**
   * Host Git commit hash seeded into the guest, or `null` for a scratch box.
   */
  base: string | null;

  /**
   * Guest commit hash most recently landed onto the host with `abx land`, if any.
   */
  landed?: string | undefined;

  /**
   * VM image template name used to create this machine.
   */
  template: string;

  /**
   * Recorded egress policy enforced on every start and stop verification.
   */
  network: NetworkPolicy;

  /**
   * Granted agent IDs configured for this box.
   */
  agents: Array<string>;

  /**
   * Credential secret bindings attached to the smolvm machine.
   */
  bindings: Array<MachineBinding>;

  /**
   * Per-agent authentication selections recorded at box creation, if configured.
   */
  auth?: Array<AgentSelection> | undefined;

  /**
   * Shared guest login profile name held by this box when using global native access.
   */
  loginProfile?: string | undefined;

  /**
   * Agents whose account connectors were turned on when the box was created. They load only when
   * the agent's selected mode can use them.
   */
  connectors?: Array<string> | undefined;

  /**
   * Agent ID whose credentials are in the middle of being revoked, if interrupted.
   */
  revoking?: string | undefined;

  /**
   * True once initial VM creation and guest setup completed successfully.
   */
  ready: boolean;

  /**
   * Interactive terminal sessions registered for this box.
   */
  sessions: Array<Session>;

  /**
   * Canonical host path of the box's `transcripts/` directory mounted into the guest.
   */
  transcripts: string;
};

/**
 * A box before its directory exists: every field except the transcript directory, whose canonical
 * path is known only once the directory is created.
 */
export type PlannedBox = Omit<Box, 'transcripts'>;

/**
 * Locates a managed box state file by workspace identity and box name.
 */
export type BoxAddress = Pick<Box, 'workspaceId' | 'name'>;

/**
 * The credential bindings, selections and pending revocation of a box.
 */
export type BoxCredentialState = Required<Pick<Box, 'bindings' | 'auth' | 'revoking'>>;

/**
 * Accepts only the identifiers used for box state paths, including renewal worker arguments.
 */
export const isWorkspaceId = (value: unknown): value is WorkspaceId => isBoxId(value);

/**
 * Accepts the lowercase UUID form used for box and repository identities.
 */
export const isBoxId = (value: unknown): value is string => {
  return isUuid(value);
};

/**
 * Reserves a new random identity. The box directory is created and the state persisted before VM
 * creation.
 */
export const newBox = (
  details: Omit<PlannedBox, 'version' | 'id' | 'ready' | 'sessions' | 'landed'>,
): PlannedBox => {
  return {
    version: STATE_VERSION,
    id: randomUUID(),
    workspaceId: details.workspaceId,
    name: details.name,
    workspacePath: details.workspacePath,
    base: details.base,
    landed: undefined,
    template: details.template,
    network: details.network,
    agents: details.agents,
    bindings: details.bindings,
    auth: details.auth,
    loginProfile: details.loginProfile ? validateProfileName(details.loginProfile) : undefined,
    connectors: details.connectors?.length ? details.connectors : undefined,
    revoking: undefined,
    ready: false,
    sessions: [],
  };
};

/**
 * Reads private state for one named box. A box of an unregistered workspace, or with no live
 * directory, returns undefined. Throws when the record does not match its directory, including a
 * transcript path other than the canonical `transcripts/` of that directory.
 */
export const readBox = (home: string, workspaceId: WorkspaceId, name: string): Box | undefined => {
  const directory = findBoxDirectory(home, workspaceId, name);
  if (directory === undefined) {
    return undefined;
  }

  const content = readPrivateFile(join(directory, BOX_FILE), {
    maxBytes: MAX_BOX_BYTES,
    forbiddenMode: GROUP_OR_OTHER_ACCESS,
    singleLink: true,
  });
  if (content === undefined) {
    return undefined;
  }

  const box = decodeBoxJson(content);
  if (
    box.workspaceId !== workspaceId ||
    box.name !== name ||
    basename(directory) !== boxDirectoryName(box)
  ) {
    throw new Error('Box identity does not match the state path.');
  }

  assertTranscriptPath(directory, box);
  return box;
};

/**
 * Returns the directory of a box below its workspace directory, without checking that it exists.
 * Throws when the workspace is not registered.
 */
export const boxDirectory = (home: string, box: Pick<Box, 'workspaceId' | 'name' | 'id'>): string =>
  join(requireWorkspaceDirectory(home, box.workspaceId), BOXES_DIRECTORY, boxDirectoryName(box));

/**
 * Finds the live directory of a named box: the one entry of `boxes/` whose name without its
 * 9-character id suffix is the box name and that holds a `box.json`. Returns undefined when the
 * workspace is not registered or no entry matches. Throws when two entries match; both are
 * preserved.
 */
export const findBoxDirectory = (
  home: string,
  workspaceId: WorkspaceId,
  name: string,
): string | undefined => {
  validateBoxName(name);
  const workspace = workspaceDirectory(home, workspaceId);
  if (workspace === undefined) {
    return undefined;
  }

  const matches = boxEntries(workspace)
    .filter((entry) => entry.name === name && entry.live)
    .map((entry) => entry.directory);
  if (matches.length > 1) {
    throw new Error(
      `More than one directory holds box ${escapeOutput(name)}: ` +
        `${matches.map((path) => escapeOutput(path)).join(', ')}. Both were preserved; ` +
        'move the one you do not need out of the boxes directory.',
    );
  }

  return matches[0];
};

/**
 * Creates the directory of a new box. When `<name>-<id8>` is already used in `boxes/` or
 * `archive/`, retries with a new id, so the returned box may carry another id than the planned one.
 * Throws when the workspace is not registered.
 */
export const claimBoxDirectory = (home: string, planned: PlannedBox): PlannedBox => {
  const workspace = requireWorkspaceDirectory(home, planned.workspaceId);
  const boxes = join(workspace, BOXES_DIRECTORY);
  makePrivateDirectory(boxes);
  syncDirectory(workspace);
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const box = attempt === 0 ? planned : { ...planned, id: randomUUID() };
    const name = boxDirectoryName(box);
    if (pathExists(join(workspace, ARCHIVE_DIRECTORY, name))) {
      continue;
    }

    try {
      mkdirSync(join(boxes, name), { mode: PRIVATE_DIRECTORY_MODE });
      // The entry must survive a crash once the machine exists, like the box.json inside it.
      syncDirectory(boxes);
      return box;
    } catch (error) {
      if (!isExistingFile(error)) {
        throw error;
      }
    }
  }

  throw new Error(`Could not create a directory for box ${escapeOutput(planned.name)}.`);
};

/**
 * Clears directories of a named box left without a `box.json` by a crashed creation. An empty one
 * is removed; one that holds anything, such as transcripts, is moved to `archive/`. Nothing below
 * `transcripts/` is read or deleted. The caller holds the box lock and found no live box.
 */
export const clearStaleBoxDirectories = (
  home: string,
  workspaceId: WorkspaceId,
  name: string,
): void => {
  validateBoxName(name);
  const workspace = workspaceDirectory(home, workspaceId);
  if (workspace === undefined) {
    return;
  }

  for (const entry of boxEntries(workspace)) {
    if (entry.name !== name || entry.live) {
      continue;
    }

    if (!removeEmptyBoxDirectory(entry.directory)) {
      const base = basename(entry.directory);
      moveToArchive(workspace, entry.directory, [base, `${base}-${hexPrefix(randomUUID(), 8)}`]);
    }
  }
};

/**
 * Moves a removed box's directory, with its record and transcripts, into the workspace's `archive/`
 * in one rename and syncs both parents. When the archive already has its name, more digits of the
 * id are appended. Returns the archive directory. The caller holds the box lock.
 */
export const archiveBox = (home: string, box: Pick<Box, 'workspaceId' | 'name' | 'id'>): string => {
  const workspace = requireWorkspaceDirectory(home, box.workspaceId);
  const names = ARCHIVE_SUFFIX_LENGTHS.map(
    (length) => `${validateBoxName(box.name)}-${hexPrefix(box.id, length)}`,
  );
  return moveToArchive(workspace, boxDirectory(home, box), names);
};

/**
 * Counts the archived boxes of a workspace: entries of its `archive/` that hold a `box.json`. An
 * unregistered workspace has none.
 */
export const countArchivedBoxes = (home: string, workspaceId: WorkspaceId): number => {
  const workspace = workspaceDirectory(home, workspaceId);
  if (workspace === undefined) {
    return 0;
  }

  return readEntries(join(workspace, ARCHIVE_DIRECTORY)).filter((entry) =>
    isRegularFile(join(workspace, ARCHIVE_DIRECTORY, entry, BOX_FILE)),
  ).length;
};

/**
 * Reads one required box, throwing if no host-owned state exists for that name. The error names the
 * kind of workspace the registry records for the id.
 */
export const requireBox = (home: string, workspaceId: WorkspaceId, name: string): Box => {
  const box = readBox(home, workspaceId, name);
  if (!box) {
    throw noSuchBox(registeredKind(home, workspaceId));
  }

  return box;
};

/**
 * Explains that a named box has no host-owned state in the current workspace.
 */
export const noSuchBox = (kind: WorkspaceKind | undefined): Error => {
  return new CliError('no-box', `No managed box has that name in this ${workspaceNoun(kind)}.`);
};

/**
 * Names a kind of workspace for use in messages. An unknown kind is a workspace.
 */
export const workspaceNoun = (kind: WorkspaceKind | undefined): string => {
  if (kind === 'git') {
    return 'repository';
  }

  if (kind === 'scratch') {
    return 'scratch directory';
  }

  return 'workspace';
};

/**
 * Lists host-owned boxes in one workspace, or all workspaces if no ID is supplied.
 */
export const listBoxes = (home: string, workspaceId?: WorkspaceId): Array<Box> => {
  return listBoxAddresses(home, workspaceId).flatMap(({ workspaceId: id, name }) => {
    const box = readBox(home, id, name);
    return box ? [box] : [];
  });
};

/**
 * Lists state-file locations without opening them, so one damaged record cannot hide others.
 * Without an id, lists the boxes of every registered workspace; a damaged registry entry is
 * skipped.
 */
export const listBoxAddresses = (home: string, workspaceId?: WorkspaceId): Array<BoxAddress> => {
  const workspaces =
    workspaceId === undefined
      ? listWorkspaces(home).flatMap((entry) => ('record' in entry ? [entry.record.id] : []))
      : [workspaceId];
  return workspaces.flatMap((id) => listWorkspaceAddresses(home, id));
};

/**
 * Atomically and durably replaces a box's `box.json` after its caller has taken the box lock. The
 * box directory must already exist: only creation makes it, so a writer cannot bring back a box
 * that `rm` archived.
 */
export const writeBox = (home: string, box: Box): void => {
  decodeBase(box.base);
  const directory = boxDirectory(home, box);
  const info = lstatOrUndefined(directory);
  if (!info?.isDirectory()) {
    throw new Error(
      `The directory of box ${escapeOutput(box.name)} is missing at ${escapeOutput(directory)}.`,
    );
  }

  assertTranscriptPath(directory, box);
  writePrivateFile(join(directory, BOX_FILE), `${JSON.stringify(box, null, 2)}\n`, {
    durable: true,
  });
};

/**
 * Returns a copy of a box with new credential state. Listing every field in its declared order
 * keeps the serialized state identical on every runtime, which a spread that adds an absent
 * optional field does not.
 */
export const withCredentialState = (box: Box, state: BoxCredentialState): Box => ({
  version: box.version,
  id: box.id,
  workspaceId: box.workspaceId,
  name: box.name,
  workspacePath: box.workspacePath,
  base: box.base,
  landed: box.landed,
  template: box.template,
  network: box.network,
  agents: box.agents,
  bindings: state.bindings,
  auth: state.auth,
  loginProfile: box.loginProfile,
  connectors: box.connectors,
  revoking: state.revoking,
  ready: box.ready,
  sessions: box.sessions,
  transcripts: box.transcripts,
});

/**
 * Returns a copy of a box that records the guest commit last landed on the host. Lists every field
 * in its declared order for the same reason as withCredentialState.
 */
export const withLanded = (box: Box, landed: string): Box => ({
  version: box.version,
  id: box.id,
  workspaceId: box.workspaceId,
  name: box.name,
  workspacePath: box.workspacePath,
  base: box.base,
  landed,
  template: box.template,
  network: box.network,
  agents: box.agents,
  bindings: box.bindings,
  auth: box.auth,
  loginProfile: box.loginProfile,
  connectors: box.connectors,
  revoking: box.revoking,
  ready: box.ready,
  sessions: box.sessions,
  transcripts: box.transcripts,
});

/**
 * Executes under the box's stable lock file. The lock file is never renamed or deleted.
 */
export const withBoxLock = <T>(
  lock: Lock,
  home: string,
  { workspaceId, name }: BoxAddress,
  action: () => T,
): T => {
  const path = lockPath(
    home,
    'workspaces',
    parseWorkspaceId(workspaceId),
    `${validateBoxName(name)}.lock`,
  );
  return withLock(lock, path, action);
};

/**
 * Lists the names of the live boxes of one workspace without opening their records. A name held by
 * two directories is listed once; reading it reports the conflict.
 */
const listWorkspaceAddresses = (home: string, id: WorkspaceId): Array<BoxAddress> => {
  const workspace = workspaceDirectory(home, id);
  if (workspace === undefined) {
    return [];
  }

  const names = new Set(boxEntries(workspace).flatMap((entry) => (entry.live ? [entry.name] : [])));
  return [...names].toSorted().map((name) => ({ workspaceId: id, name }));
};

/**
 * The name of a box's directory: its name and the first 8 hex digits of its id.
 */
const boxDirectoryName = (box: Pick<Box, 'name' | 'id'>): string =>
  `${validateBoxName(box.name)}-${hexPrefix(parseId(box.id), 8)}`;

/**
 * Rejects a record whose transcript directory is not the canonical `transcripts/` of the box
 * directory it was read from or is written to, so a record cannot make abx mount another folder.
 */
const assertTranscriptPath = (directory: string, box: Box): void => {
  if (box.transcripts !== join(realpathSync(directory), TRANSCRIPTS_DIRECTORY)) {
    throw invalidState('transcript directory');
  }
};

/**
 * Returns the directory of a registered workspace, or undefined for an unregistered id.
 */
const workspaceDirectory = (home: string, workspaceId: WorkspaceId): string | undefined =>
  findWorkspace(home, parseWorkspaceId(workspaceId))?.directory;

/**
 * Returns the directory of a registered workspace. Throws for an unregistered id.
 */
const requireWorkspaceDirectory = (home: string, workspaceId: WorkspaceId): string => {
  const directory = workspaceDirectory(home, workspaceId);
  if (directory === undefined) {
    throw new Error('The workspace of this box is not registered.');
  }

  return directory;
};

/**
 * Returns the kind the registry records for a workspace, or undefined when it cannot tell.
 */
const registeredKind = (home: string, workspaceId: WorkspaceId): WorkspaceKind | undefined => {
  try {
    return findWorkspace(home, workspaceId)?.record.kind;
  } catch {
    return undefined;
  }
};
