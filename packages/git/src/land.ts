import { systemToolPath } from '@agent-box/host-platform';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GitLocation } from './git-command.ts';
import type { LandingMode } from './landing-mode.ts';
import type { Repository } from './repository.ts';
import type { ReviewToken } from './review.ts';

import { createBundle, gitScratchDirectory, importBundle, initBare } from './bundle.ts';
import { executableChanges } from './changes.ts';
import { executablePathsUnconfirmed, GitError, reviewStale } from './errors.ts';
import { LAND_TRANSACTION } from './generated/scripts.gen.ts';
import { GIT_BINARY, GIT_CONFIG_ARGS, git, gitResult, runGitScript } from './git-command.ts';
import { inspectHistory } from './history.ts';
import { objectId, writeEmptyTree } from './repository.ts';
import { commitTree, validateResult } from './result.ts';
import { RESULT_REF, readReview, stageLocation, validateCandidate } from './review.ts';

/**
 * Marker filename written inside `repo.gitDir` while `land-transaction.sh` mutates the worktree;
 * its presence blocks subsequent landings until the user reconciles an interrupted transaction.
 */
const RECOVERY_FILE = 'agent-box-land-recovery';

/**
 * Exit code from `land-transaction.sh` when the destination ref or HEAD changed before lock
 * acquisition.
 */
const DESTINATION_CHANGED = 21;

/**
 * Exit code from `land-transaction.sh` when the destination worktree has tracked or staged changes.
 */
const DIRTY_WORKTREE = 22;

/**
 * Exit code from `land-transaction.sh` when `git read-tree -n` detects an overlapping untracked
 * path.
 */
const WORKTREE_CONFLICT = 23;

/**
 * Git versions that ignore GIT_ATTR_SOURCE still give info/attributes precedence over every
 * .gitattributes file. Reset all six attributes Git uses for content conversion.
 */
const CHECKOUT_ATTRIBUTES = '* !crlf !ident !filter !eol !text !working-tree-encoding\n';

/**
 * What to land: the guest base, a reader for the current guest tip, whether changes to
 * execution-sensitive paths are confirmed, and the landing mode (fast-forward by default).
 */
export type LandRequest = {
  /**
   * Canonical commit ID the box was seeded from.
   */
  readonly base: string;

  /**
   * Callback returning the guest's current task tip; called before and after object promotion.
   */
  readonly readGuestTip: () => string;

  /**
   * True when the caller has explicitly confirmed changes to execution-sensitive paths.
   */
  readonly allowExecutablePaths: boolean;

  /**
   * Requested landing mode; defaults to `'fast-forward'` when omitted.
   */
  readonly mode?: LandingMode;

  /**
   * Records successful application before the transaction recovery file is removed.
   */
  readonly onApplied?: (() => void) | undefined;
};

/**
 * Checks that a consumed review still matches the guest and records the destination's exact commit
 * or staged squash tree. The caller verifies the checkout identity and holds the repo lock. Throws
 * if the result changed or an interrupted landing has not been reconciled.
 */
export const verifyLandedCandidate = (
  repo: Repository,
  stagingPath: string,
  request: Pick<LandRequest, 'base' | 'readGuestTip' | 'mode'>,
): string => {
  assertNoPendingLanding(repo);
  const token = readReviewForLanding(repo, stagingPath, request);
  if (token.mode === 'squash') {
    assertDestination(repo, token);
    assertIndexSupported(repo);
    const location = { cwd: repo.root, gitDir: repo.gitDir };
    const staged = gitResult(location, [
      'diff',
      '--cached',
      '--quiet',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      token.result,
      '--',
    ]);
    if (staged.code !== 0) {
      throw reviewStale('The staged squash changed since landing.');
    }
  } else {
    assertDestination(repo, { ...token, expectedDestTip: token.result });
  }

  return token.candidate;
};

/**
 * Recheck a recorded review against the currently observed guest tip and exact host branch, then
 * apply its prepared result under a compare-and-set ref transaction. The caller holds the repo
 * lock.
 */
export const landCandidate = (
  repo: Repository,
  stagingPath: string,
  request: LandRequest,
): string => {
  const recovery = assertNoPendingLanding(repo);
  const token = readReviewForLanding(repo, stagingPath, request);
  const { mode } = token;
  assertDestination(repo, token);
  const stage = stageLocation(stagingPath);
  validateCandidate(stage, token.base, token.candidate);
  validateResult(stage, mode, {
    destination: token.expectedDestTip,
    candidate: token.candidate,
    result: token.result,
  });
  const unchanged =
    mode === 'squash' ? commitTree(stage, token.expectedDestTip) : token.expectedDestTip;
  if (token.result === unchanged) {
    request.onApplied?.();
    return token.result;
  }

  const executablePaths = executionSensitiveLandingPaths(stage, token);
  if (executablePaths.length > 0 && !request.allowExecutablePaths) {
    throw executablePathsUnconfirmed(executablePaths);
  }

  const scratch = gitScratchDirectory();
  try {
    assertIndexSupported(repo);
    const checkout = promoteCandidate(repo, stage, token, scratch);
    assertGuestTip(token, request.base, request.readGuestTip());
    assertDestination(repo, token);
    applyCandidate({ repo, checkout, token, recovery, scratch });
    request.onApplied?.();
    rmSync(recovery);
    return token.result;
  } catch (cause) {
    if (existsSync(recovery)) {
      throw pendingRecovery();
    }

    throw cause;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Loads the pinned review and refuses a changed guest tip or mismatched landing mode.
 */
const readReviewForLanding = (
  repo: Repository,
  stagingPath: string,
  {
    base,
    readGuestTip,
    mode = 'fast-forward',
  }: Pick<LandRequest, 'base' | 'readGuestTip' | 'mode'>,
): ReviewToken => {
  const token = readReview(repo, stagingPath);
  if (token.mode !== mode) {
    throw new GitError(
      'landing-mode-mismatch',
      'The review was prepared for a different landing mode.',
      mode,
    );
  }

  assertGuestTip(token, base, readGuestTip());
  return token;
};

/**
 * Returns the transaction marker path or refuses an unreconciled landing in this checkout.
 */
const assertNoPendingLanding = (repo: Repository): string => {
  const recovery = join(repo.gitDir, RECOVERY_FILE);
  if (existsSync(recovery)) {
    throw pendingRecovery();
  }

  return recovery;
};

/**
 * Collects display-safe execution-sensitive paths between the destination tip and reviewed result,
 * including intermediate commits for non-squash landings.
 */
const executionSensitiveLandingPaths = (stage: GitLocation, token: ReviewToken): Array<string> => {
  const paths = executableChanges(stage, token.expectedDestTip, token.result);
  if (token.mode === 'squash') {
    return paths;
  }

  const historyPaths = inspectHistory(stage, token.expectedDestTip, token.result);
  return [...new Set([...paths, ...historyPaths])];
};

/**
 * Isolated bare Git metadata prepared for safely updating the host index and worktree.
 */
type Checkout = {
  /**
   * Path to the temporary bare Git directory containing neutral `info/attributes`.
   */
  readonly controlled: string;

  /**
   * Empty tree object ID passed via `GIT_ATTR_SOURCE` to disable attribute filters.
   */
  readonly attributes: string;

  /**
   * Resolved path to the destination repository's Git index file.
   */
  readonly index: string;
};

/**
 * Inputs required to run the `land-transaction.sh` worktree and ref update transaction.
 */
type ApplyCandidateOptions = {
  /**
   * Destination host repository being updated.
   */
  readonly repo: Repository;

  /**
   * Isolated bare checkout and index metadata prepared by `promoteCandidate`.
   */
  readonly checkout: Checkout;

  /**
   * Verified review token describing the expected destination tip, branch, result, and mode.
   */
  readonly token: ReviewToken;

  /**
   * Path to the recovery marker file inside `repo.gitDir`.
   */
  readonly recovery: string;

  /**
   * Temporary scratch directory used as the working directory for FIFO creation.
   */
  readonly scratch: string;
};

/**
 * Imports the reviewed result objects from staging into the host object store via a bounded bundle
 * and prepares an isolated bare Git directory with neutral checkout attributes.
 */
const promoteCandidate = (
  repo: Repository,
  stage: GitLocation & { readonly gitDir: string },
  token: ReviewToken,
  scratch: string,
): Checkout => {
  const controlled = join(scratch, 'host.git');
  initBare(controlled, repo.format);
  const info = join(controlled, 'info');
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, 'attributes'), CHECKOUT_ATTRIBUTES);

  const hostObjects = { cwd: repo.root, gitDir: controlled, objects: repo.objects };
  git(hostObjects, ['update-ref', '--no-deref', 'HEAD', token.expectedDestTip]);
  const attributes = writeEmptyTree(hostObjects);
  const bundle = join(scratch, 'land.bundle');
  createBundle(
    { ...stage, objects: join(stage.gitDir, 'objects') },
    bundle,
    RESULT_REF,
    token.expectedDestTip,
  );
  if (importBundle(hostObjects, bundle, RESULT_REF) !== token.result) {
    throw reviewStale('The prepared result changed before host promotion.');
  }

  const host = { cwd: repo.root, gitDir: repo.gitDir };
  const index = git(host, ['rev-parse', '--git-path', 'index']).trimEnd();
  return { controlled, attributes, index };
};

/**
 * Executes `land-transaction.sh` to lock the destination ref, update the index and worktree, and
 * commit the ref transaction. Throws a typed `GitError` or generic error on failure.
 */
const applyCandidate = ({
  repo,
  checkout,
  token,
  recovery,
  scratch,
}: ApplyCandidateOptions): void => {
  systemToolPath('/usr/bin/mkfifo');
  const env = {
    ABX_GIT_DIR: repo.gitDir,
    ABX_CONTROLLED_DIR: checkout.controlled,
    ABX_WORKTREE: repo.root,
    ABX_INDEX_FILE: checkout.index,
    ABX_OBJECTS_DIR: repo.objects,
    ABX_ATTRIBUTES_TREE: checkout.attributes,
    ABX_BRANCH: token.destRef,
    ABX_OLD_COMMIT: token.expectedDestTip,
    ABX_NEW_COMMIT: token.result,
    ABX_RECOVERY_FILE: recovery,
    ABX_LAND_MODE: token.mode,
  };
  const result = runGitScript(
    LAND_TRANSACTION,
    [systemToolPath(GIT_BINARY), ...GIT_CONFIG_ARGS],
    scratch,
    env,
  );
  requireCompletedLanding(result);
};

/**
 * Verifies that the reviewed base and candidate commit IDs still match the guest's current tip.
 */
const assertGuestTip = (token: ReviewToken, base: string, tip: string): void => {
  if (token.base !== objectId(base) || token.candidate !== objectId(tip)) {
    throw reviewStale('The box commit changed since the review.');
  }
};

/**
 * Verifies that `HEAD` still points to `token.destRef` and resolves to `token.expectedDestTip`.
 */
const assertDestination = (repo: Repository, token: ReviewToken): void => {
  const location = { cwd: repo.root, gitDir: repo.gitDir };
  const branch = gitResult(location, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']);
  const tip = gitResult(location, ['rev-parse', '--verify', token.destRef]);
  if (branch.code !== 0 || branch.text.trimEnd() !== token.destRef) {
    throw destinationChanged();
  }

  if (tip.code !== 0 || tip.text.trim() !== token.expectedDestTip) {
    throw destinationChanged();
  }
};

/**
 * Rejects repositories with an in-progress merge/rebase/cherry-pick/revert or non-regular index
 * entries (such as skip-worktree, assume-unchanged, or unmerged stages).
 */
const assertIndexSupported = (repo: Repository): void => {
  const location = { cwd: repo.root, gitDir: repo.gitDir };
  const gitPaths = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
  ];
  for (const item of gitPaths) {
    const path = git(location, ['rev-parse', '--git-path', item]).trimEnd();
    if (existsSync(path)) {
      throw new Error('Finish the pending Git operation before landing.');
    }
  }

  const entries = git(location, ['ls-files', '-v', '-z']).split('\0');
  for (const entry of entries) {
    if (entry && entry[0] !== 'H') {
      throw new Error('Land requires a regular index without hidden or unmerged entries.');
    }
  }
};

/**
 * Builds the error instructing the user how to reconcile an interrupted landing recovery file.
 */
const pendingRecovery = (): Error =>
  new Error(
    `Landing was interrupted. The Git directory's ${RECOVERY_FILE} file records the branch, ` +
      'previous tip, reviewed result, and mode. Inspect git status and git rev-parse HEAD. ' +
      'Preserve local changes and reconcile the index and worktree before removing the file.',
  );

/**
 * Builds the `review-stale` error thrown when the destination branch or tip moved after review.
 */
const destinationChanged = (): Error =>
  reviewStale('The destination branch or tip changed since the review.');

/**
 * Translates the exit status of `land-transaction.sh` into a success return or typed failure.
 */
const requireCompletedLanding = (result: number | null): void => {
  switch (result) {
    case 0:
      return;
    case DESTINATION_CHANGED:
      throw reviewStale('Could not lock the reviewed destination branch and tip.');
    case DIRTY_WORKTREE:
      throw new GitError(
        'dirty-worktree',
        'The destination has tracked or staged changes. Save them before landing.',
      );
    case WORKTREE_CONFLICT:
      throw new GitError(
        'worktree-conflict',
        'The candidate overlaps existing worktree paths. Move them before landing.',
      );
    case null:
    default:
      throw new Error('Git could not complete the landing transaction.');
  }
};
