import { escapeOutput } from '@agent-box/smolvm';

import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { Workspace } from './host.ts';

import { readMarker } from '../workspaces/marker.ts';

/**
 * The checkout and shared workspace identity the TUI displayed before an action was confirmed.
 */
export type ExpectedWorkspaceTarget = {
  /**
   * UUID of the shared workspace, or undefined for an unlinked folder.
   */
  readonly workspaceId: string | undefined;

  /**
   * Expected Git or scratch workspace kind.
   */
  readonly workspaceKind: WorkspaceKind;

  /**
   * Canonical path used to identify the workspace shared with linked worktrees.
   */
  readonly workspacePath: string;

  /**
   * Canonical root of the checkout or scratch folder where the command runs.
   */
  readonly checkoutPath: string;

  /**
   * Displayed Git ref, or null for detached HEAD. Omitted when the branch was not inspected.
   */
  readonly checkoutRef?: string | null;
};

/**
 * Checks a resolved workspace against the confirmation and returns its verified marker UUID. Throws
 * when the path, workspace kind, branch, or marker differs.
 */
export function assertExpectedWorkspace(
  resolved: Workspace,
  target: ExpectedWorkspaceTarget,
): string | undefined {
  const checkoutPath = resolved.repo?.root ?? resolved.path;
  if (checkoutPath !== target.checkoutPath) {
    throw new Error(
      `Checkout path ${escapeOutput(target.checkoutPath)} now resolves to ` +
        `${escapeOutput(checkoutPath)}. Refresh the TUI before continuing.`,
    );
  }

  if (resolved.path !== target.workspacePath) {
    throw new Error(
      `Workspace path ${escapeOutput(target.workspacePath)} now resolves to ` +
        `${escapeOutput(resolved.path)}. Refresh the TUI before continuing.`,
    );
  }

  if (resolved.kind !== target.workspaceKind) {
    throw new Error(
      `Workspace ${escapeOutput(target.workspacePath)} changed kind from ` +
        `${target.workspaceKind} to ${resolved.kind}. Refresh the TUI before continuing.`,
    );
  }

  if (target.checkoutRef !== undefined && resolved.repo?.branch !== target.checkoutRef) {
    throw new Error(
      `The branch checked out in ${escapeOutput(target.checkoutPath)} changed. ` +
        'Refresh the TUI before continuing.',
    );
  }

  const markerId = readMarker(resolved.markerDirectory);
  assertExpectedMarker(target, markerId);
  return markerId;
}

/**
 * Throws if a workspace marker differs from the marker shown when the TUI confirmed an action.
 */
export function assertExpectedMarker(
  target: ExpectedWorkspaceTarget,
  markerId: string | undefined,
): void {
  if (markerId !== target.workspaceId) {
    throw changedMarker(target, markerId);
  }
}

/**
 * Explains whether the expected marker appeared, disappeared, or now refers elsewhere.
 */
function changedMarker(target: ExpectedWorkspaceTarget, markerId: string | undefined): Error {
  const path = escapeOutput(target.workspacePath);
  if (target.workspaceId === undefined) {
    return new Error(
      `Folder ${path} is now linked to a registered workspace. Refresh the TUI before continuing.`,
    );
  }

  if (markerId === undefined) {
    return new Error(`Workspace marker for ${path} is missing. Refresh the TUI before continuing.`);
  }

  return new Error(
    `Folder ${path} now belongs to a different workspace. Refresh the TUI before continuing.`,
  );
}
