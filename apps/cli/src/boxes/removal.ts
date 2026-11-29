import { rmSync } from 'node:fs';

import type { BoxContext } from './host.ts';
import type { Box } from './state.ts';

import { CliError } from '../output/cli-error.ts';
import { classify, formatError } from '../output/errors.ts';
import { step } from '../output/progress.ts';
import { boxCommand } from './command-hint.ts';
import { assertGuestProfileReleased } from './credentials/guest-profile.ts';
import { boxStagingPath, guestTaskTip } from './git.ts';
import { openGitBox } from './lifecycle.ts';
import { assertBoxIdentity, machineName } from './machine.ts';
import { archiveBox, requireBox } from './state.ts';
import { stopBox } from './stop.ts';

/**
 * Whether to skip the safety checks. `force` stops a running box and skips the check for guest
 * commits that were never landed.
 */
export type RemoveOptions = {
  /**
   * Stops a running box, skips checking for unlanded guest commits, and allows archiving host state
   * when the underlying machine is already missing.
   */
  force: boolean;

  /**
   * UUID of the box the user selected in an interactive removal preview.
   */
  expectedId?: string | undefined;
};

/**
 * Where a removed box went. `archive` is its directory below the workspace's `archive/`, holding
 * `box.json` and `transcripts/`. `machine` is its smolvm machine name and `machineMissing` is true
 * when that machine was already gone, so nothing was deleted from smolvm.
 */
export type RemovedBox = {
  /**
   * The box id, unique across workspaces.
   */
  id: string;

  /**
   * The box directory below the workspace's `archive/`.
   */
  archive: string;

  /**
   * The smolvm machine name of the box.
   */
  machine: string;

  /**
   * Whether the machine was already gone before the removal.
   */
  machineMissing: boolean;
};

/**
 * Deletes a box's machine and Git staging repository, then moves its directory into the workspace's
 * `archive/` in one rename, in that order, so an interrupted removal can be retried. The caller
 * holds the box lock; the lock file lives outside the box directory and is kept.
 *
 * Without `force`, refuses a running box, a box whose machine is missing, and a Git box whose task
 * branch has commits beyond its base that abx land never landed. Checking a stopped Git box starts
 * it briefly. A box holding a shared guest login profile returns it before deletion, even with
 * `force`. If its machine is missing, the box record is kept so the profile can be returned after
 * recovery. Throws if the machine labels belong to another box.
 */
export const removeBox = (ctx: BoxContext, name: string, options: RemoveOptions): RemovedBox => {
  const saved = requireBox(ctx.home, ctx.workspaceId, name);
  if (options.expectedId !== undefined && saved.id !== options.expectedId) {
    throw new Error(`Box ${name} was replaced. Select the box again and confirm removal.`);
  }

  const machine = machineName(saved);
  const status = ctx.backend.status(machine);
  if (status === undefined) {
    assertGuestProfileReleased(ctx, saved);
    if (!options.force) {
      throw new CliError(
        'machine-missing',
        `Machine ${machine} of box ${name} is missing, so its guest commits cannot be checked. ` +
          `Check the smolvm state directory, or use ${boxCommand(saved, 'rm')} --force to ` +
          'remove its host state.',
      );
    }

    step(`Delete ${name}`);
  } else {
    assertBoxIdentity(saved, status);
    if (status.state === 'running' && !options.force) {
      throw new CliError(
        'box-running',
        `Box ${name} is running. Stop it with ${boxCommand(saved, 'stop')} first, or use ` +
          `${boxCommand(saved, 'rm')} --force to stop and remove it.`,
      );
    }

    if (!options.force && saved.base !== null) {
      step(`Check ${name} for unlanded commits`);
      assertLanded(ctx, saved);
    }

    step(`Stop ${name}`);
    stopBox(ctx, requireBox(ctx.home, ctx.workspaceId, name), { force: options.force });
    step(`Delete ${name}`);
    ctx.backend.delete(machine);
  }

  rmSync(boxStagingPath(ctx.home, saved), { recursive: true, force: true });
  return {
    id: saved.id,
    archive: archiveBox(ctx.home, saved),
    machine,
    machineMissing: status === undefined,
  };
};

/**
 * Starts the stopped box, reads its task branch and stops it again. Throws when the tip is neither
 * the base commit nor the last commit landed with abx land.
 */
const assertLanded = (ctx: BoxContext, saved: Box): void => {
  const { name } = saved;
  let tip: string;
  try {
    const { vm } = openGitBox(ctx, name);
    try {
      tip = guestTaskTip(vm, name);
    } finally {
      stopBox(ctx, requireBox(ctx.home, ctx.workspaceId, name), { force: false });
    }
  } catch (error) {
    // Keep the cause's code, such as machine-missing, so a caller can act on it.
    const { code, retryable } = classify(error);
    throw new CliError(
      code,
      `Could not check box ${name} for unlanded commits: ${formatError(error)}`,
      { hint: `Use ${boxCommand(saved, 'rm')} --force to remove it without checking.`, retryable },
    );
  }

  if (tip !== saved.base && tip !== saved.landed) {
    throw new CliError(
      'unlanded-commits',
      `Box ${name} has guest commits that were never landed. Review them with ` +
        `${boxCommand(saved, 'diff')} and land them with ${boxCommand(saved, 'land')}, or use ` +
        `${boxCommand(saved, 'rm')} --force to delete them.`,
    );
  }
};
