import type { LandingMode } from './landing-mode.ts';

/**
 * Failures a caller can act on without reading the message:
 *
 * - `review-stale`: the reviewed candidate, result or destination differs from the review.
 * - `landing-mode-mismatch`: the review was prepared for another landing mode. `mode` is the
 *   requested one.
 * - `dirty-worktree`: the destination has tracked or staged changes.
 * - `worktree-conflict`: the candidate overlaps untracked paths in the destination.
 * - `executable-paths-unconfirmed`: the landing changes execution-sensitive paths (Git hooks, CI
 *   workflows, executable files) and the caller did not confirm them. `paths` lists them.
 */
export type GitErrorCode =
  | 'review-stale'
  | 'landing-mode-mismatch'
  | 'dirty-worktree'
  | 'worktree-conflict'
  | 'executable-paths-unconfirmed';

/**
 * A Git review or landing failure with a stable code. The message describes what happened and never
 * names a command; callers add their own remediation.
 */
export class GitError extends Error {
  /**
   * Machine-readable failure classification callers can branch on.
   */
  readonly code: GitErrorCode;

  /**
   * Requested landing mode when `code` is `landing-mode-mismatch`; otherwise `undefined`.
   */
  readonly mode: LandingMode | undefined;

  /**
   * Execution-sensitive paths requiring confirmation when `code` is `executable-paths-unconfirmed`.
   */
  readonly paths: ReadonlyArray<string>;

  constructor(
    code: GitErrorCode,
    message: string,
    mode?: LandingMode,
    paths: ReadonlyArray<string> = [],
  ) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.mode = mode;
    this.paths = paths;
  }
}

/**
 * Builds the error for a review that differs from what would be landed.
 */
export const reviewStale = (message: string): GitError => new GitError('review-stale', message);

/**
 * Builds the error for a landing that changes execution-sensitive paths the caller has not
 * confirmed. The message lists the paths, one per line.
 */
export const executablePathsUnconfirmed = (paths: ReadonlyArray<string>): GitError =>
  new GitError(
    'executable-paths-unconfirmed',
    `Confirm changes to these host or CI executable paths first:\n${paths.join('\n')}`,
    undefined,
    paths,
  );
