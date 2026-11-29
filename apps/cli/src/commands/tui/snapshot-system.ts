import { escapeOutput } from '@agent-box/smolvm';
import { basename } from 'node:path';

import type { Host, HostOptions } from '../../boxes/host.ts';
import type { Platform } from '../../platform/requirements.ts';
import type { Readiness } from '../../status/readiness.ts';
import type { CommandContext } from '../command.ts';
import type { TuiSnapshot, TuiWorkspaceRow } from './tui.types.ts';

import { checkHome } from '../../home.ts';
import { formatError } from '../../output/errors.ts';
import { missingBoxRequirement } from '../../platform/command-requirements.ts';
import { inspectRequirements } from '../../platform/requirements.ts';
import { readReadiness } from '../../status/readiness.ts';
import { countBoxes, folderStatus } from '../../workspaces/link.ts';
import { listWorkspaces } from '../../workspaces/registry.ts';
import { readCurrent } from '../workspace.ts';

/**
 * Fallback error reported when readiness inspection fails without a host readiness object.
 */
export const READINESS_UNAVAILABLE = 'Host readiness could not be inspected.';

/**
 * Result of checking `$ABX_HOME` without creating directories.
 */
export type HomeCheckResult = {
  /**
   * Validated `$ABX_HOME` path, or undefined when invalid or damaged.
   */
  readonly home: string | undefined;

  /**
   * Error message when `$ABX_HOME` could not be validated, or null.
   */
  readonly error: string | null;
};

/**
 * Result of inspecting host readiness once for a snapshot refresh.
 */
export type ReadinessCheckResult = {
  /**
   * Inspected host readiness, or undefined when inspection failed.
   */
  readonly readiness: Readiness | undefined;

  /**
   * Error message explaining why readiness could not be read, or null.
   */
  readonly error: string | null;
};

/**
 * Result of opening the smolvm host for a snapshot refresh.
 */
export type HostOpenResult = {
  /**
   * Opened read-only host, or undefined when unavailable.
   */
  readonly host: Host | undefined;

  /**
   * Error message explaining why the host could not be opened, or null.
   */
  readonly error: string | null;
};

/**
 * Returns an empty image readiness record when host readiness could not be inspected.
 */
export function emptyImage(): NonNullable<TuiSnapshot['image']> {
  return {
    present: false,
    template: null,
    agents: [],
    digest: null,
    guestArch: null,
    metadataVersion: null,
    artifactDigest: null,
  };
}

/**
 * Returns the configured home path, or an error when ABX_HOME is invalid or damaged.
 */
export function safeCheckHome(): HomeCheckResult {
  try {
    return { home: checkHome(), error: null };
  } catch (error) {
    return { home: undefined, error: formatError(error) };
  }
}

/**
 * Reads host readiness once per snapshot without throwing when the home or backend is unavailable.
 */
export function safeReadiness(
  homeCheck: HomeCheckResult,
  context: Pick<CommandContext, 'scratch' | 'lock'>,
  platform: Platform,
): ReadinessCheckResult {
  if (homeCheck.home === undefined) {
    return { readiness: undefined, error: homeCheck.error ?? READINESS_UNAVAILABLE };
  }

  try {
    const readiness = readReadiness({
      home: homeCheck.home,
      platform: inspectRequirements(platform),
      workspace: () => {
        try {
          return readCurrent(context, { readOnly: true });
        } catch {
          return null;
        }
      },
    });
    return { readiness, error: null };
  } catch (error) {
    return { readiness: undefined, error: formatError(error) };
  }
}

/**
 * Opens smolvm once with the fresh readiness backend probe when prerequisites are healthy.
 */
export function openHostIfSupported(
  context: Pick<CommandContext, 'openHost'>,
  readiness: Readiness | undefined,
  readinessError: string | null,
): HostOpenResult {
  if (readiness === undefined) {
    return { host: undefined, error: readinessError ?? READINESS_UNAVAILABLE };
  }

  const missing = missingBoxRequirement(readiness.requirements);
  if (missing !== undefined) {
    return { host: undefined, error: readiness.backend.error ?? missing.detail };
  }

  try {
    const openOptions: HostOptions = { create: false, fresh: true, probe: readiness.backend };
    const host = context.openHost(openOptions);
    return { host, error: null };
  } catch (error) {
    return { host: undefined, error: formatError(error) };
  }
}

/**
 * Reads all registered workspaces and annotates folder status and box counts.
 */
export function readWorkspaces(
  home: string,
  currentWorkspaceId: string | undefined,
): Array<TuiWorkspaceRow> {
  return listWorkspaces(home).map((entry): TuiWorkspaceRow => {
    if (!('record' in entry)) {
      return {
        id: null,
        name: escapeOutput(basename(entry.directory)),
        kind: null,
        path: null,
        status: 'damaged',
        boxes: { live: 0, archived: 0 },
        current: false,
        message: escapeOutput(entry.error),
      };
    }

    const { record } = entry;
    return {
      id: record.id,
      name: escapeOutput(record.name),
      kind: record.kind,
      path: escapeOutput(record.path),
      status: folderStatus(record),
      boxes: countBoxes(home, record.id),
      current: record.id === currentWorkspaceId,
      message: null,
    };
  });
}

/**
 * Summarizes host readiness for the System -> Host sub-tab.
 */
export function readHostInfo(
  platform: Platform,
  home: string | undefined,
  readiness: Readiness | undefined,
  readinessError?: string | null,
): TuiSnapshot['host'] {
  if (readiness !== undefined) {
    return {
      os: readiness.host.os,
      arch: readiness.host.arch,
      guestArch: readiness.host.guestArch,
      support: readiness.host.support,
      homePath: escapeOutput(readiness.home.path),
      homeLayout: readiness.home.layout,
      homeExists: readiness.home.exists,
      backendVersion: readiness.backend.version,
      backendSupported: readiness.backend.supported,
      backendError: readiness.backend.error ?? null,
      requirements: readiness.requirements,
      next: readiness.next,
    };
  }

  return {
    os: platform.host.os,
    arch: platform.host.arch,
    guestArch: platform.host.guestArch,
    support: platform.host.support,
    homePath: home === undefined ? '(invalid ABX_HOME)' : escapeOutput(home),
    homeLayout: null,
    homeExists: false,
    backendVersion: null,
    backendSupported: false,
    backendError: readinessError ?? READINESS_UNAVAILABLE,
    requirements: [],
    next: [],
  };
}
