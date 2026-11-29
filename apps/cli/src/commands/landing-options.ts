import type { LandingMode } from '@agent-box/git';

import type { ParsedArgs } from './flags.ts';

import { flag } from './flags.ts';
import { UsageError } from './usage-error.ts';

/**
 * Flag selecting merge landing mode for divergent box and checkout histories.
 */
const MERGE = '--merge';

/**
 * Flag selecting squash landing mode to review or stage the combined tree without committing.
 */
const SQUASH = '--squash';

/**
 * The landing mode flags common to diff and land.
 */
export const LANDING_OPTIONS = [
  flag(MERGE, 'Review or land divergent history with a merge.'),
  flag(SQUASH, 'Review the final tree or stage it on the host for a later commit.'),
];

/**
 * How help states the landing mode used without --merge or --squash.
 */
export const DEFAULT_LANDING_NOTE = 'Without --merge or --squash the landing mode is fast-forward.';

/**
 * Reads the landing mode, requiring at most one mode flag.
 */
export const parseLandingMode = (args: ParsedArgs): LandingMode => {
  if (args.has(MERGE) && args.has(SQUASH)) {
    throw new UsageError('Choose at most one of --merge and --squash.');
  }

  if (args.has(MERGE)) {
    return 'merge';
  }

  return args.has(SQUASH) ? 'squash' : 'fast-forward';
};
