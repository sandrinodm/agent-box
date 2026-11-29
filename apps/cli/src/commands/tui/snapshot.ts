import type { MachineStatus, Smolvm } from '@agent-box/smolvm';

import { taskRef } from '@agent-box/git';
import { escapeOutput } from '@agent-box/smolvm';
import { basename } from 'node:path';

import type { Box, BoxAddress } from '../../boxes/state.ts';
import type { WorkspaceRecord } from '../../workspaces/registry.ts';
import type { CommandContext } from '../command.ts';
import type { TuiBox, TuiSession, TuiSnapshot } from './tui.types.ts';

import { describeBoxAccess } from '../../boxes/credentials/box-access.ts';
import { inspectBox } from '../../boxes/machine.ts';
import { BRANCH_REF_PREFIX } from '../../boxes/names.ts';
import { listBoxAddresses, readBox } from '../../boxes/state.ts';
import { formatError } from '../../output/errors.ts';
import { currentPlatform } from '../../platform/requirements.ts';
import { liveSessionSockets, sessionSocket } from '../../sessions/terminal.ts';
import { listWorkspaces } from '../../workspaces/registry.ts';
import { readAuthSubjects, resolveSnapshotRenewals } from './snapshot-auth.ts';
import { readRepoInfo } from './snapshot-repo.ts';
import {
  emptyImage,
  openHostIfSupported,
  readHostInfo,
  readWorkspaces,
  safeCheckHome,
  safeReadiness,
} from './snapshot-system.ts';

/**
 * Backend machine state indicating a live running VM.
 */
const RUNNING_STATE = 'running';

/**
 * Number of hex characters shown when falling back to a workspace UUID prefix.
 */
const SHORT_ID_LENGTH = 8;

/**
 * Options controlling which optional guest or renewal probes run when refreshing a snapshot.
 */
export type SnapshotOptions = {
  /**
   * When true, probes live dtach sockets inside running boxes.
   */
  probeSessions?: boolean;

  /**
   * When true, inspects renewal worker status for running boxes.
   */
  probeRenewals?: boolean;
};

/**
 * Internal options shared while building box rows across all registered workspaces.
 */
type BoxReadOptions = {
  /**
   * Validated `$ABX_HOME` directory path.
   */
  home: string;

  /**
   * Open smolvm backend, or undefined when unavailable.
   */
  backend: Smolvm | undefined;

  /**
   * Registered workspaces keyed by workspace UUID.
   */
  registry: ReadonlyMap<string, WorkspaceRecord>;

  /**
   * Workspace UUID of the current launch directory, if any.
   */
  currentWorkspaceId: string | undefined;

  /**
   * Whether to query live guest dtach sockets for running boxes.
   */
  probeSessions: boolean;
};

/**
 * Reads a complete read-only snapshot of the current repository and machine-wide abx environment.
 * Creates no state, writes no workspace markers, and starts no stopped VMs.
 */
export function readTuiSnapshot(
  context: Pick<CommandContext, 'scratch' | 'directory' | 'lock' | 'openHost' | 'platform'>,
  options: SnapshotOptions = {},
): TuiSnapshot {
  const platform = context.platform ?? currentPlatform();
  const homeCheck = safeCheckHome();
  const readinessCheck = safeReadiness(homeCheck, context, platform);
  const { home } = homeCheck;
  const { readiness } = readinessCheck;
  const registry = home === undefined ? new Map<string, WorkspaceRecord>() : readRegistry(home);
  const repoState = readRepoInfo(context, registry);
  const hostResult = openHostIfSupported(context, readiness, readinessCheck.error);
  const backend = hostResult.host?.backend;
  const currentWorkspaceId = repoState.repo?.workspaceId;
  const boxes =
    home === undefined
      ? []
      : readAllBoxes({
          home,
          backend,
          registry,
          currentWorkspaceId,
          probeSessions: options.probeSessions === true,
        });
  const renewalState = resolveSnapshotRenewals({
    context,
    home,
    homeError: homeCheck.error,
    hostResult,
    readiness,
    registry,
    currentWorkspaceId,
    probeRenewals: options.probeRenewals === true,
  });
  const auth = readAuthSubjects(readiness, readinessCheck.error);
  const authError = readinessCheck.error ?? auth.find((subject) => subject.error)?.error ?? null;
  const workspaces = home === undefined ? [] : readWorkspaces(home, currentWorkspaceId);
  return {
    directory: context.directory,
    repo: repoState.repo,
    repoUnavailableReason: repoState.reason,
    image: readiness === undefined ? emptyImage() : readiness.image,
    boxes,
    sessionsProbed: options.probeSessions === true && backend !== undefined,
    auth,
    authError,
    ...renewalState,
    workspaces,
    host: readHostInfo(platform, home, readiness, readinessCheck.error),
  };
}

/**
 * Lists every managed box across all workspaces plus orphan smolvm machines lacking host state.
 */
function readAllBoxes(options: BoxReadOptions): Array<TuiBox> {
  const knownIds = new Set<string>();
  const rows: Array<TuiBox> = [];
  for (const address of listBoxAddresses(options.home)) {
    const row = readBoxEntry(address, options, knownIds);
    if (row !== undefined) {
      rows.push(row);
    }
  }

  if (options.backend !== undefined) {
    rows.push(...readOrphanMachines(options.backend, knownIds, options));
  }

  return rows.toSorted(compareBoxes);
}

/**
 * Reads one managed box record, converting corrupt state files into per-box error rows.
 */
function readBoxEntry(
  address: BoxAddress,
  options: BoxReadOptions,
  knownIds: Set<string>,
): TuiBox | undefined {
  try {
    const saved = readBox(options.home, address.workspaceId, address.name);
    if (saved === undefined) {
      return undefined;
    }

    knownIds.add(saved.id);
    return buildBoxRow(saved, options);
  } catch (error) {
    const workspace = options.registry.get(address.workspaceId);
    const safeWorkspaceId = escapeOutput(address.workspaceId);
    return {
      name: escapeOutput(address.name),
      id: undefined,
      workspaceId: safeWorkspaceId,
      workspaceName: escapeOutput(workspace?.name ?? safeWorkspaceId.slice(0, SHORT_ID_LENGTH)),
      workspacePath: workspace?.path,
      workspaceKind: workspace?.kind,
      inCurrentWorkspace: address.workspaceId === options.currentWorkspaceId,
      status: 'error',
      state: null,
      machine: null,
      branch: null,
      base: null,
      landed: null,
      network: null,
      agents: [],
      access: [],
      sessions: [],
      message: formatError(error),
    };
  }
}

/**
 * Collects display-only smolvm machines carrying agent-box labels without a matching host
 * `box.json`.
 */
function readOrphanMachines(
  backend: Smolvm,
  knownIds: ReadonlySet<string>,
  options: Pick<BoxReadOptions, 'registry' | 'currentWorkspaceId'>,
): Array<TuiBox> {
  const orphans: Array<TuiBox> = [];
  for (const status of safeListMachines(backend)) {
    const id = status.labels['agent-box.id'];
    const workspaceId = status.labels['agent-box.workspace'];
    const name = status.labels['agent-box.box'];
    if (!id || !workspaceId || !name || knownIds.has(id)) {
      continue;
    }

    const workspace = options.registry.get(workspaceId);
    const safeWorkspaceId = escapeOutput(workspaceId);
    const safeMachine = escapeOutput(status.name);
    orphans.push({
      name: escapeOutput(name),
      id: undefined,
      workspaceId: safeWorkspaceId,
      workspaceName: escapeOutput(workspace?.name ?? safeWorkspaceId.slice(0, SHORT_ID_LENGTH)),
      workspacePath: workspace?.path,
      workspaceKind: workspace?.kind,
      inCurrentWorkspace: workspaceId === options.currentWorkspaceId,
      status: 'missing-state',
      state: escapeOutput(status.reportedState),
      machine: safeMachine,
      branch: null,
      base: null,
      landed: null,
      network: null,
      agents: [],
      access: [],
      sessions: [],
      message: `Missing host state (${safeMachine}).`,
    });
  }

  return orphans;
}

/**
 * Builds one TUI box entry from host state and optional backend inspection.
 */
function buildBoxRow(saved: Box, options: BoxReadOptions): TuiBox {
  const workspace = options.registry.get(saved.workspaceId);
  const workspacePath = workspace?.path ?? saved.workspacePath;
  const workspaceKind = workspace?.kind ?? (saved.base === null ? 'scratch' : 'git');
  const branch =
    workspaceKind === 'git' ? taskRef(saved.name).slice(BRANCH_REF_PREFIX.length) : null;
  const baseFields = {
    name: saved.name,
    id: saved.id,
    workspaceId: saved.workspaceId,
    workspaceName: escapeOutput(workspace?.name ?? basename(workspacePath)),
    workspacePath,
    workspaceKind,
    inCurrentWorkspace: saved.workspaceId === options.currentWorkspaceId,
    branch,
    base: saved.base,
    landed: saved.landed ?? null,
    agents: saved.agents,
    access: describeBoxAccess(saved),
  };
  if (!saved.ready) {
    return {
      ...baseFields,
      status: 'incomplete',
      state: 'incomplete',
      machine: null,
      network: saved.network,
      sessions: [],
      message: 'Box creation did not complete.',
    };
  }

  if (options.backend === undefined) {
    return {
      ...baseFields,
      status: 'ready',
      state: null,
      machine: null,
      network: saved.network,
      sessions: mapRecordedSessions(saved, undefined),
      message: null,
    };
  }

  return inspectReadyBox(saved, baseFields, options.backend, options.probeSessions);
}

/**
 * Queries smolvm for a ready box's machine state and optional live dtach sessions.
 */
function inspectReadyBox(
  saved: Box,
  baseFields: Omit<TuiBox, 'status' | 'state' | 'machine' | 'network' | 'sessions' | 'message'>,
  backend: Smolvm,
  probeSessions: boolean,
): TuiBox {
  try {
    const { box, status } = inspectBox(backend, saved);
    const live =
      probeSessions && status.state === RUNNING_STATE
        ? safeLiveSockets(backend, status)
        : undefined;
    return {
      ...baseFields,
      status: 'ready',
      state: escapeOutput(status.reportedState),
      machine: escapeOutput(status.name),
      network: box.network,
      sessions: mapRecordedSessions(box, live),
      message: null,
    };
  } catch (error) {
    return {
      ...baseFields,
      status: 'error',
      state: null,
      machine: null,
      network: saved.network,
      sessions: mapRecordedSessions(saved, undefined),
      message: formatError(error),
    };
  }
}

/**
 * Converts recorded box sessions into TUI rows, annotating live socket status when probed.
 */
function mapRecordedSessions(box: Box, live: Set<string> | undefined): Array<TuiSession> {
  return box.sessions.map((session) => ({
    name: escapeOutput(session.name),
    program: escapeOutput(session.program),
    conversation: session.conversation,
    conversationState: session.conversationState,
    running:
      live === undefined
        ? null
        : live.has(sessionSocket({ name: session.name, program: session.program })),
  }));
}

/**
 * Queries live dtach sockets in a running box after re-verifying it is still running.
 */
function safeLiveSockets(backend: Smolvm, status: MachineStatus): Set<string> | undefined {
  try {
    if (backend.status(status.name)?.state !== RUNNING_STATE) {
      return undefined;
    }

    return liveSessionSockets(backend.machine(status.name));
  } catch {
    return undefined;
  }
}

/**
 * Lists smolvm machines safely, returning an empty list if the backend call fails.
 */
function safeListMachines(backend: Smolvm): ReadonlyArray<MachineStatus> {
  try {
    return backend.list();
  } catch {
    return [];
  }
}

/**
 * Sorts current-workspace boxes first, then running boxes, then workspace and box names.
 */
function compareBoxes(left: TuiBox, right: TuiBox): number {
  const current = Number(right.inCurrentWorkspace) - Number(left.inCurrentWorkspace);
  if (current !== 0) {
    return current;
  }

  const running = Number(right.state === RUNNING_STATE) - Number(left.state === RUNNING_STATE);
  if (running !== 0) {
    return running;
  }

  return (
    left.workspaceName.localeCompare(right.workspaceName) || left.name.localeCompare(right.name)
  );
}

/**
 * Reads the workspace registry by id, skipping damaged entries.
 */
function readRegistry(home: string): Map<string, WorkspaceRecord> {
  return new Map(
    listWorkspaces(home).flatMap((entry) =>
      'record' in entry ? [[entry.record.id, entry.record] as const] : [],
    ),
  );
}
