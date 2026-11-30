import type { BackendProbe } from '@agent-box/smolvm';

import { isRecord } from '@agent-box/agent-api';
import { escapeOutput } from '@agent-box/smolvm';
import { basename } from 'node:path';

import type { Host, HostOptions } from '../../boxes/host.ts';
import type { Box } from '../../boxes/state.ts';
import type { Readiness } from '../../status/readiness.ts';
import type { WorkspaceRecord } from '../../workspaces/registry.ts';
import type { CommandContext } from '../command.ts';
import type { HostOpenResult } from './snapshot-system.ts';
import type { TuiAuthMode, TuiAuthSubject, TuiBoxRenewal, TuiSnapshot } from './tui.types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { boxRenewalStatus } from '../../boxes/credentials/renewal-status.ts';
import { listBoxes } from '../../boxes/state.ts';
import { formatError } from '../../output/errors.ts';
import { AGENT_LABELS } from '../wizard/catalog.ts';
import { READINESS_UNAVAILABLE } from './snapshot-system.ts';

/**
 * Backend machine state indicating a live running VM.
 */
const RUNNING_STATE = 'running';

/**
 * Fallback error shown when authentication readiness could not be inspected.
 */
const AUTH_UNAVAILABLE_MESSAGE = 'Authentication status unavailable.';

/**
 * Valid authentication mode kinds produced by `abx auth status --json`.
 */
const AUTH_KINDS = new Set(['credential', 'host-login', 'native-login', 'unsupported']);

/**
 * Valid credential access routes produced by `abx auth status --json`.
 */
const AUTH_ACCESS = new Set(['masked', 'global', 'local']);

/**
 * Options for probing per-box credential renewal status across all workspaces.
 */
export type RenewalProbeOptions = {
  /**
   * Command context providing read-only host access.
   */
  context: Pick<CommandContext, 'openHost'>;

  /**
   * Validated `$ABX_HOME` directory path.
   */
  home: string;

  /**
   * Registered workspaces keyed by workspace UUID.
   */
  registry: ReadonlyMap<string, WorkspaceRecord>;

  /**
   * Workspace UUID of the current launch directory, if any.
   */
  currentWorkspaceId: string | undefined;

  /**
   * Already opened host for the current snapshot refresh, when available.
   */
  host?: Host | undefined;

  /**
   * Fresh backend probe from the current snapshot refresh, passed to `openHost` when needed.
   */
  probe?: BackendProbe | undefined;
};

/**
 * Outcome of probing per-box credential renewal status across all workspaces.
 */
export type RenewalProbeResult = {
  /**
   * Whether renewal inspection succeeded or could not reach the host or box store.
   */
  readonly status: 'ok' | 'unavailable';

  /**
   * Host-level error when renewal inspection could not run, or null.
   */
  readonly error: string | null;

  /**
   * Per-box renewal reports, including per-box error rows for boxes that failed inspection.
   */
  readonly reports: Array<TuiBoxRenewal>;
};

/**
 * Renewal status fields attached to a `TuiSnapshot`.
 */
export type SnapshotRenewalState = {
  /**
   * Renewal reports for inspected boxes.
   */
  readonly renewals: ReadonlyArray<TuiBoxRenewal>;

  /**
   * Whether renewals were not probed, succeeded, or were unavailable.
   */
  readonly renewalsStatus: TuiSnapshot['renewalsStatus'];

  /**
   * Error explaining why renewals are unavailable, or null.
   */
  readonly renewalsError: string | null;
};

/**
 * Inputs for resolving the renewal snapshot fields during `readTuiSnapshot`.
 */
export type SnapshotRenewalParams = {
  /**
   * Command context providing read-only host access.
   */
  readonly context: Pick<CommandContext, 'openHost'>;

  /**
   * Validated `$ABX_HOME` directory path, or undefined when unavailable.
   */
  readonly home: string | undefined;

  /**
   * Home validation error message, or null.
   */
  readonly homeError: string | null;

  /**
   * Result of opening the host once for the snapshot.
   */
  readonly hostResult: HostOpenResult;

  /**
   * Inspected host readiness, or undefined when unavailable.
   */
  readonly readiness: Readiness | undefined;

  /**
   * Registered workspaces keyed by workspace UUID.
   */
  readonly registry: ReadonlyMap<string, WorkspaceRecord>;

  /**
   * Workspace UUID of the current launch directory, if any.
   */
  readonly currentWorkspaceId: string | undefined;

  /**
   * Whether the caller requested live renewal inspection.
   */
  readonly probeRenewals: boolean;
};

/**
 * Resolves the renewal snapshot state, distinguishing unprobed, ok, and unavailable explicitly.
 */
export function resolveSnapshotRenewals(params: SnapshotRenewalParams): SnapshotRenewalState {
  if (!params.probeRenewals) {
    return { renewals: [], renewalsStatus: 'unprobed', renewalsError: null };
  }

  if (params.home === undefined) {
    return {
      renewals: [],
      renewalsStatus: 'unavailable',
      renewalsError: params.homeError ?? READINESS_UNAVAILABLE,
    };
  }

  if (params.hostResult.host === undefined) {
    return {
      renewals: [],
      renewalsStatus: 'unavailable',
      renewalsError: params.hostResult.error ?? 'Host backend is unavailable.',
    };
  }

  const probe = readBoxRenewals({
    context: params.context,
    home: params.home,
    registry: params.registry,
    currentWorkspaceId: params.currentWorkspaceId,
    host: params.hostResult.host,
    probe: params.readiness?.backend,
  });
  return {
    renewals: probe.reports,
    renewalsStatus: probe.status,
    renewalsError: probe.error,
  };
}

/**
 * Reads credential renewal reports for ready boxes across all workspaces without resolving secrets.
 */
export function readBoxRenewals(options: RenewalProbeOptions): RenewalProbeResult {
  const { context, home, registry, currentWorkspaceId } = options;
  let host: Host;
  try {
    const openOptions: HostOptions =
      options.probe !== undefined
        ? { create: false, fresh: true, probe: options.probe }
        : { create: false, fresh: true };
    host = options.host ?? context.openHost(openOptions);
  } catch (error) {
    return { status: 'unavailable', error: formatError(error), reports: [] };
  }

  let boxes: Array<Box>;
  try {
    boxes = listBoxes(home);
  } catch (error) {
    return { status: 'unavailable', error: formatError(error), reports: [] };
  }

  const reports: Array<TuiBoxRenewal> = [];
  for (const box of boxes) {
    if (!box.ready || (box.bindings.length === 0 && (box.auth?.length ?? 0) === 0)) {
      continue;
    }

    const report = readSingleRenewal(host, box, registry, currentWorkspaceId);
    if (report !== undefined) {
      reports.push(report);
    }
  }

  return { status: 'ok', error: null, reports };
}

/**
 * Inspects one box's renewal report, retaining an error row if inspection fails so failures are
 * never silently dropped.
 */
function readSingleRenewal(
  host: Host,
  box: Box,
  registry: ReadonlyMap<string, WorkspaceRecord>,
  currentWorkspaceId: string | undefined,
): TuiBoxRenewal | undefined {
  const workspace = registry.get(box.workspaceId);
  const workspaceKind = workspace?.kind ?? (box.base === null ? 'scratch' : 'git');
  const common = {
    box: box.name,
    workspaceId: box.workspaceId,
    workspaceName: escapeOutput(workspace?.name ?? basename(box.workspacePath)),
    workspacePath: workspace?.path ?? box.workspacePath,
    workspaceKind,
    inCurrentWorkspace: box.workspaceId === currentWorkspaceId,
  };
  try {
    const report = boxRenewalStatus(host, box);
    if (report.machine !== RUNNING_STATE && report.credentials.length === 0) {
      return undefined;
    }

    return {
      ...common,
      machine: escapeOutput(report.machine),
      worker: escapeOutput(report.worker),
      action: report.action === null ? null : escapeOutput(report.action),
      credentials: report.credentials.map((entry) => ({
        agent: entry.agent,
        state: escapeOutput(entry.state),
        expiresAt: entry.expiresAt,
      })),
      error: null,
    };
  } catch (error) {
    return {
      ...common,
      machine: 'unknown',
      worker: 'unknown',
      action: null,
      credentials: [],
      error: formatError(error),
    };
  }
}

/**
 * Extracts machine-wide authentication rows from `readReadiness` without touching secret values.
 */
export function readAuthSubjects(
  readiness: Readiness | undefined,
  readinessError?: string | null,
): Array<TuiAuthSubject> {
  const unavailableError = readinessError ?? AUTH_UNAVAILABLE_MESSAGE;
  const rows: Array<TuiAuthSubject> = AGENT_NAMES.map((name): TuiAuthSubject => {
    const entry = readiness?.agents.find((agent) => agent.name === name);
    if (readiness === undefined || entry === undefined || entry.auth === null) {
      return {
        id: name,
        label: AGENT_LABELS[name],
        inImage: entry?.inImage ?? false,
        ready: entry?.ready ?? false,
        configured: null,
        modes: [],
        error: unavailableError,
      };
    }

    const parsed = parseAuthEntry(entry.auth);
    return {
      id: name,
      label: AGENT_LABELS[name],
      inImage: entry.inImage,
      ready: entry.ready,
      configured: parsed.configured,
      modes: parsed.modes,
      error: parsed.valid ? null : AUTH_UNAVAILABLE_MESSAGE,
    };
  });
  rows.push({
    id: 'github',
    label: 'GitHub (read-only)',
    inImage: true,
    ready: false,
    configured: null,
    modes: [
      {
        provider: 'github',
        mode: 'pat',
        kind: 'credential',
        access: 'masked',
        status: 'unverified',
        configured: false,
        description: 'Read-only repository mappings; credential binding is disabled.',
      },
    ],
    error: readiness === undefined ? unavailableError : null,
  });
  return rows;
}

/**
 * Decoded agent authentication summary and available routes.
 */
type ParsedAuthEntry = {
  /**
   * Whether the raw entry had a valid object shape.
   */
  valid: boolean;

  /**
   * Saved configuration summary, or null when unconfigured.
   */
  configured: TuiAuthSubject['configured'];

  /**
   * Decoded supported authentication modes.
   */
  modes: Array<TuiAuthMode>;
};

/**
 * Decodes one agent entry produced by `authStatusJson` into typed TUI rows.
 */
function parseAuthEntry(entry: unknown): ParsedAuthEntry {
  if (!isRecord(entry)) {
    return { valid: false, configured: null, modes: [] };
  }

  const configured = decodeConfigured(entry.configured);
  const rawModes: ReadonlyArray<unknown> = Array.isArray(entry.modes) ? entry.modes : [];
  const modes: Array<TuiAuthMode> = [];
  for (const item of rawModes) {
    const decoded = decodeAuthMode(item);
    if (decoded !== undefined) {
      modes.push(decoded);
    }
  }

  return { valid: true, configured, modes };
}

/**
 * Decodes the `configured` summary of an agent's auth status entry.
 */
function decodeConfigured(raw: unknown): TuiAuthSubject['configured'] {
  if (!isRecord(raw)) {
    return null;
  }

  const { provider, mode, access, profile } = raw;
  if (typeof provider !== 'string' || typeof mode !== 'string' || typeof access !== 'string') {
    return null;
  }

  return {
    provider,
    mode,
    access,
    profile: typeof profile === 'string' ? profile : null,
  };
}

/**
 * Decodes one mode entry from `authStatusJson`, skipping malformed objects.
 */
function decodeAuthMode(item: unknown): TuiAuthMode | undefined {
  if (!isRecord(item)) {
    return undefined;
  }

  const { provider, mode, kind, access, status, configured, description } = item;
  const decodedKind = decodeModeKind(kind);
  const decodedAccess = decodeModeAccess(access);
  if (
    typeof provider !== 'string' ||
    typeof mode !== 'string' ||
    decodedKind === undefined ||
    decodedAccess === undefined ||
    typeof status !== 'string' ||
    typeof configured !== 'boolean' ||
    typeof description !== 'string'
  ) {
    return undefined;
  }

  return {
    provider,
    mode,
    kind: decodedKind,
    access: decodedAccess,
    status,
    configured,
    description,
  };
}

/**
 * Narrows an unknown mode kind string to the union accepted by `TuiAuthMode`.
 */
function decodeModeKind(value: unknown): TuiAuthMode['kind'] | undefined {
  if (typeof value !== 'string' || !AUTH_KINDS.has(value)) {
    return undefined;
  }

  if (value === 'credential' || value === 'host-login' || value === 'native-login') {
    return value;
  }

  return 'unsupported';
}

/**
 * Narrows an unknown access value to the union accepted by `TuiAuthMode`.
 */
function decodeModeAccess(value: unknown): TuiAuthMode['access'] | undefined {
  if (value === null) {
    return null;
  }

  if (typeof value !== 'string' || !AUTH_ACCESS.has(value)) {
    return undefined;
  }

  if (value === 'masked' || value === 'global') {
    return value;
  }

  return 'local';
}
