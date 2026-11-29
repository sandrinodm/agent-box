import type { LandingMode } from '@agent-box/git';

import type { ResolvedWorkspaceTarget } from './actions.ts';
import type { ExpectedTarget, TuiOutcome, TuiState } from './model.types.ts';
import type { TuiBox } from './tui.types.ts';

import {
  READY_STATUSES,
  requireActionableBox,
  runOutcome,
  workspaceTargetPrefix,
} from './actions.ts';

/**
 * Landing modes offered for both review and landing, in display order.
 */
export const LAND_MODES = [
  { id: 'fast-forward', label: 'Fast-forward · move current branch cleanly', flag: null },
  { id: 'squash', label: 'Squash · stage final tree without committing', flag: '--squash' },
  { id: 'merge', label: 'Merge · join histories with a merge commit', flag: '--merge' },
] as const satisfies ReadonlyArray<{ id: LandingMode; label: string; flag: string | null }>;

/**
 * Builds matching diff and land commands for the chosen landing mode.
 */
export function landingBoxArgs(
  prefix: ReadonlyArray<string>,
  box: TuiBox,
  verb: 'diff' | 'land',
  modeIndex: number,
): Array<string> {
  const flag = (LAND_MODES[modeIndex] ?? LAND_MODES[0]).flag;
  return flag === null ? [...prefix, verb, box.name] : [...prefix, verb, box.name, flag];
}

/**
 * Builds a diff outcome for a ready Git box, or sets a notice otherwise.
 */
export function diffBoxOutcome(state: TuiState, box: TuiBox): TuiOutcome {
  const resolved = requireGitBoxTarget(state, box, 'diff');
  if (resolved === null) {
    return 'redraw';
  }

  return landingBoxOutcome(resolved.target, box, 'diff', 0);
}

/**
 * Resolves a ready Git box for either review or landing.
 */
export function requireGitBoxTarget(
  state: TuiState,
  box: TuiBox,
  verb: 'diff' | 'land',
): Extract<ResolvedWorkspaceTarget, { ok: true }> | null {
  const resolved = requireActionableBox(state, box, READY_STATUSES);
  if (resolved === null || box.branch !== null) {
    return resolved;
  }

  const action = verb === 'diff' ? 'Diff' : 'Landing';
  state.notice = { kind: 'info', message: `${action} is only available for Git boxes.` };
  return null;
}

/**
 * Runs the selected Git review or landing command after validating its original target.
 */
export function landingBoxOutcome(
  target: ExpectedTarget,
  box: TuiBox,
  verb: 'diff' | 'land',
  modeIndex: number,
): TuiOutcome {
  const args = landingBoxArgs(workspaceTargetPrefix(target), box, verb, modeIndex);
  const summary = verb === 'diff' ? `Review diff for ${box.name}` : `Land commits from ${box.name}`;
  return {
    ...runOutcome(args, true, summary, target),
    boxConstraint: { kind: 'git-action', target },
  };
}
