import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { ExpectedWorkspaceTarget } from './expected-workspace.ts';
import type { BoxContext } from './host.ts';

import { CliError } from '../output/cli-error.ts';
import { readMarker } from '../workspaces/marker.ts';
import { assertExpectedMarker } from './expected-workspace.ts';
import { defaultBoxName } from './names.ts';
import { listBoxes, readBox, workspaceNoun } from './state.ts';

/**
 * Selects an explicit or unique box. With `create`, derives a name when the workspace has no box.
 * Without it, an empty workspace throws.
 */
export const resolveBoxName = (
  ctx: BoxContext,
  explicit: string | undefined,
  options: { create: boolean },
): string => {
  if (explicit !== undefined) {
    return explicit;
  }

  const boxes = listBoxes(ctx.home, ctx.workspaceId);
  if (boxes.length === 1 && boxes[0]) {
    return boxes[0].name;
  }

  if (boxes.length > 1) {
    throw new CliError(
      'ambiguous-box',
      `Choose a box: ${boxes.map((box) => box.name).join(', ')}.`,
    );
  }

  if (!options.create) {
    throw noManagedBoxes(ctx.kind);
  }

  return defaultBoxName(ctx.repo?.branch ?? null);
};

/**
 * Explains why a command that requires an existing box cannot pick one.
 */
export const noManagedBoxes = (kind: WorkspaceKind): Error => {
  return new CliError('no-box', `This ${workspaceNoun(kind)} has no managed boxes.`);
};

/**
 * Rechecks whether a launch may create or reopen the named box while holding its lock. An internal
 * TUI create request must produce a new box in its displayed workspace.
 */
export function assertCreatable(
  ctx: BoxContext,
  name: string,
  options: { create?: boolean; createTarget?: ExpectedWorkspaceTarget | undefined },
  markerDirectory: string,
): void {
  if (options.create !== false && options.createTarget === undefined) {
    return;
  }

  const target = options.createTarget;
  if (target !== undefined) {
    const claimed = { ...target, workspaceId: target.workspaceId ?? ctx.workspaceId };
    assertExpectedMarker(claimed, ctx.workspaceId);
    assertExpectedMarker(claimed, readMarker(markerDirectory));
  }

  const exists = readBox(ctx.home, ctx.workspaceId, name) !== undefined;
  if (options.create === false && !exists) {
    throw missingLaunchBox(name, ctx.kind);
  }

  if (options.createTarget !== undefined && exists) {
    throw new CliError('box-exists', `Box ${name} already exists in this workspace.`);
  }
}

/**
 * Explains that a launch with creation disabled requires an existing box of the selected name.
 */
export function missingLaunchBox(name: string, kind: WorkspaceKind): CliError {
  return new CliError('no-box', `Box ${name} does not exist in this ${workspaceNoun(kind)}.`, {
    hint: 'Pass --create to create it, or run abx ls to list the boxes.',
  });
}
