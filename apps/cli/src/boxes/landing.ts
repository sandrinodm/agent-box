import type { GitReview, LandingMode } from '@agent-box/git';

import { GitError, inspectRepository, verifyLandedCandidate } from '@agent-box/git';
import { join } from 'node:path';

import type { GitBoxContext } from './host.ts';

import { withLock } from '../lock.ts';
import { step } from '../output/progress.ts';
import {
  GROUP_OR_OTHER_ACCESS,
  makePrivateDirectory,
  readPrivateFile,
  writePrivateFile,
} from '../private-files.ts';
import { boxStagingPath, guestTaskTip, landRepository, reviewRepository } from './git.ts';
import { openGitBox } from './lifecycle.ts';
import { requireBox, withLanded, writeBox } from './state.ts';

/**
 * The landing lock guards the host repository's refs, so it lives in `<git common dir>/abx/` and is
 * shared by every abx home that lands into the repository.
 */
const LAND_LOCK_PATH = ['abx', 'land.lock'] as const;

/**
 * Stored in the private review staging repository, so every fresh review replaces its receipt.
 */
const LANDING_RECEIPT = 'agent-box-landed';

/**
 * Maximum receipt size in bytes, including both checkout paths after JSON escaping.
 */
const MAX_LANDING_RECEIPT_BYTES = 65_536;

/**
 * How guest work is reviewed. `present` must show the whole review, and a throw from it keeps the
 * review from authorizing a landing.
 */
export type ReviewOptions = {
  /**
   * How the reviewed commits will be applied to the host checkout (`fast-forward`, `merge`, or
   * `squash`). The stored review token binds landing to this mode.
   */
  mode: LandingMode;

  /**
   * Callback that renders the review to the user before authorization is recorded. Throwing aborts
   * the review without authorizing a landing.
   */
  present: (review: GitReview) => void;
};

/**
 * How reviewed work is landed. `allowExecutablePaths` confirms execution-sensitive changes.
 */
export type LandOptions = {
  /**
   * Landing mode that must match the mode recorded by the preceding review.
   */
  mode: LandingMode;

  /**
   * Permits landing changes to execution-sensitive paths (such as build files or hooks) that would
   * otherwise be rejected with `executable-paths-unconfirmed`.
   */
  allowExecutablePaths: boolean;

  /**
   * Branch displayed by an interactive caller, when it must still be checked out at landing.
   */
  expectedRef?: string | null | undefined;
};

/**
 * Reviews a box's task branch against its recorded base for one landing mode. The caller holds the
 * box lock. Throws if the box is missing, has no Git base or cannot be opened.
 */
export const reviewBox = (ctx: GitBoxContext, name: string, options: ReviewOptions): GitReview => {
  const { base, vm } = openGitBox(ctx, name);
  return reviewRepository(vm, ctx.repo, {
    stagingPath: boxStagingPath(ctx.home, requireBox(ctx.home, ctx.workspaceId, name)),
    base,
    box: name,
    present: options.present,
    mode: options.mode,
  });
};

/**
 * What a landing did. `already-landed` means the reviewed result is still applied to the same
 * checkout and the guest tip is unchanged. `head` is the checkout's HEAD afterwards and `landed`
 * the guest commit recorded as landed.
 */
export type LandOutcome = {
  /**
   * Whether this landing applied commits or found nothing new.
   */
  result: 'landed' | 'already-landed';

  /**
   * The checkout's HEAD commit after the landing.
   */
  head: string;

  /**
   * The guest commit recorded as landed.
   */
  landed: string;
};

/**
 * Lands the previously reviewed commit of a box under the checkout's landing lock. The caller holds
 * the box lock. The checkout is inspected again inside the lock, so a branch that moved since the
 * review is rejected. Records the landed guest commit in the box state. Repeating a consumed review
 * reports `already-landed` when the guest and destination still match its result.
 */
export const landBox = (ctx: GitBoxContext, name: string, options: LandOptions): LandOutcome => {
  const { base, vm } = openGitBox(ctx, name);
  const box = requireBox(ctx.home, ctx.workspaceId, name);
  const stagingPath = boxStagingPath(ctx.home, box);
  return withLock(ctx.lock, landLockPath(ctx.repo.commonDir), () => {
    const repo = inspectRepository(ctx.repo.root);
    if (options.expectedRef !== undefined && repo.branch !== options.expectedRef) {
      throw new GitError('review-stale', 'The destination branch changed before landing.');
    }

    const receiptPath = join(stagingPath, LANDING_RECEIPT);
    const identity = JSON.stringify([repo.root, repo.gitDir]);
    const receipt = readPrivateFile(receiptPath, {
      maxBytes: MAX_LANDING_RECEIPT_BYTES,
      forbiddenMode: GROUP_OR_OTHER_ACCESS,
      singleLink: true,
    });
    if (receipt !== undefined) {
      if (receipt !== identity) {
        throw new GitError('review-stale', 'The review was already landed in another checkout.');
      }

      const landed = verifyLandedCandidate(repo, stagingPath, {
        base,
        mode: options.mode,
        readGuestTip: () => guestTaskTip(vm, name),
      });
      rememberLanding(ctx, name, landed);
      return { result: 'already-landed', head: repo.base, landed };
    }

    step('Apply the reviewed commits to the checkout');
    const landed = landRepository(vm, repo, {
      stagingPath,
      base,
      box: name,
      allowExecutablePaths: options.allowExecutablePaths,
      mode: options.mode,
      onApplied: () => writePrivateFile(receiptPath, identity, { durable: true }),
    });
    rememberLanding(ctx, name, landed.guest);
    return { result: 'landed', head: inspectRepository(ctx.repo.root).base, landed: landed.guest };
  });
};

/**
 * Records the guest commit for removal checks. A retry repairs an interrupted box state write.
 */
const rememberLanding = (ctx: GitBoxContext, name: string, landed: string): void => {
  const saved = requireBox(ctx.home, ctx.workspaceId, name);
  if (saved.landed !== landed) {
    writeBox(ctx.home, withLanded(saved, landed));
  }
};

/**
 * Returns the landing lock of a repository, creating its private directory.
 */
const landLockPath = (commonDir: string): string => {
  const [directory, file] = LAND_LOCK_PATH;
  makePrivateDirectory(join(commonDir, directory));
  return join(commonDir, directory, file);
};
