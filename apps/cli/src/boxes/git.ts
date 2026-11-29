import type { GitReview, LandingMode, Repository } from '@agent-box/git';
import type { Vm } from '@agent-box/smolvm';

import {
  BASE_REF,
  MAX_BUNDLE_BYTES,
  createBaseBundle,
  gitScratchDirectory,
  landCandidate,
  objectId,
  reviewCandidate,
  taskRef,
} from '@agent-box/git';
import { guestCommand } from '@agent-box/guest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Box } from './state.ts';

import { GUEST_WORK_DIR } from '../guest.ts';
import { BRANCH_REF_PREFIX } from './names.ts';
import { boxDirectory } from './state.ts';

/**
 * Matches the temporary directory path created inside the guest for bundle transfer so host code
 * refuses to pass an unexpected guest-controlled path to `rm -rf` or file copy operations.
 */
const GUEST_BUNDLE_PATTERN = /^\/tmp\/abx-git\.[A-Za-z0-9]{8}$/;

/**
 * Base `git` command prefix used inside the guest with hooks and fsmonitor disabled so untrusted
 * guest repository configuration cannot execute arbitrary commands.
 */
const GUEST_GIT = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/**
 * Minimal VM file-transfer and command-execution surface required for guest Git operations.
 */
type GitVm = Pick<Vm, 'copyFrom' | 'copyTo' | 'exec'>;

/**
 * Shared parameters identifying a box's guest task branch and host staging repository.
 */
type GuestBranch = {
  /**
   * The host-owned Git staging path of the box.
   */
  stagingPath: string;

  /**
   * The host commit the box was created from.
   */
  base: string;

  /**
   * The box name, which also names its task branch.
   */
  box: string;

  /**
   * How the reviewed work joins the host branch.
   */
  mode: LandingMode;
};

/**
 * A review of the guest task branch. `present` runs before the review can authorize landing.
 */
export type ReviewRepositoryRequest = GuestBranch & {
  present: (review: GitReview) => void;
};

/**
 * A landing of the reviewed guest commit. `allowExecutablePaths` confirms execution-sensitive
 * changes.
 */
export type LandRepositoryRequest = GuestBranch & {
  allowExecutablePaths: boolean;
  /**
   * Records the applied result while the Git recovery marker is still present.
   */
  onApplied?: () => void;
};

/**
 * Returns the host-owned Git staging repository of a box: `staging.git` in its box directory.
 */
export const boxStagingPath = (
  home: string,
  box: Pick<Box, 'workspaceId' | 'name' | 'id'>,
): string => join(boxDirectory(home, box), 'staging.git');

/**
 * Give a fresh box only the selected host history, checked out as its dedicated task branch.
 */
export const seedRepository = (vm: GitVm, repo: Repository, box: string): void => {
  const branch = taskRef(box).slice(BRANCH_REF_PREFIX.length);
  const temporary = gitScratchDirectory();
  try {
    const local = join(temporary, 'base.bundle');
    createBaseBundle(repo, local);
    const guest = guestScratch(vm);
    try {
      const bundle = `${guest}/base.bundle`;
      vm.copyTo(local, bundle);
      runGuestCommand(
        vm,
        guestCommand(
          'git-seed',
          { bundle, base: repo.base, sourceRef: BASE_REF, branch, format: repo.format },
          { timeout: '60s' },
        ),
        'seed the Git task branch',
      );
    } finally {
      removeGuestScratch(vm, guest);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};

/**
 * Import a bounded copy of the guest ref and authorize the review after presentation succeeds.
 */
export const reviewRepository = (
  vm: GitVm,
  repo: Repository,
  request: ReviewRepositoryRequest,
): GitReview => {
  const { stagingPath, base, box, present, mode } = request;
  const ref = taskRef(box);
  const candidate = guestCandidate(vm, ref);
  if (candidate === base) {
    return reviewCandidate(repo, stagingPath, {
      input: { base, ref, candidate, bundle: null },
      present,
      mode,
    });
  }

  const temporary = gitScratchDirectory();
  try {
    const guest = guestScratch(vm);
    try {
      const output = `${guest}/candidate.bundle`;
      runGuestCommand(
        vm,
        guestCommand(
          'git-pack',
          { ref, base: objectId(base), output, maxBytes: MAX_BUNDLE_BYTES },
          { timeout: '60s' },
        ),
        'pack the Git task branch',
      );
      const bundle = join(temporary, 'candidate.bundle');
      vm.copyFrom(output, bundle, MAX_BUNDLE_BYTES);
      return reviewCandidate(repo, stagingPath, {
        input: { base, ref, candidate, bundle },
        present,
        mode,
      });
    } finally {
      removeGuestScratch(vm, guest);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};

/**
 * The outcome of a landing: the resulting host commit and the guest commit that was landed.
 */
export type LandedCommits = {
  /**
   * Resulting commit SHA on the host repository after applying the landing.
   */
  host: string;

  /**
   * Reviewed guest task-branch commit SHA that was landed.
   */
  guest: string;
};

/**
 * Land the exact previously reviewed guest commit while the caller holds both landing locks.
 */
export const landRepository = (
  vm: GitVm,
  repo: Repository,
  request: LandRepositoryRequest,
): LandedCommits => {
  const { stagingPath, base, box, allowExecutablePaths, mode, onApplied } = request;
  const ref = taskRef(box);
  // Every tip read is checked against the review before the landing proceeds, so the last one is
  // the reviewed guest commit.
  let guest = '';
  const host = landCandidate(repo, stagingPath, {
    base,
    readGuestTip: () => {
      guest = cleanGuestTip(vm, ref);
      return guest;
    },
    allowExecutablePaths,
    mode,
    onApplied,
  });
  return { host, guest };
};

/**
 * Reads the commit at the tip of a box's guest task branch. The box must be running.
 */
export const guestTaskTip = (vm: GitVm, box: string): string => guestCandidate(vm, taskRef(box));

/**
 * Verifies the guest working tree has no uncommitted or untracked changes and returns the commit
 * SHA at `ref`. Throws if the working tree is dirty or `ref` cannot be resolved.
 */
const cleanGuestTip = (vm: GitVm, ref: string): string => {
  const status = runGuestCommand(
    vm,
    [...GUEST_GIT, 'status', '--porcelain=v1', '--untracked-files=normal'],
    'check Git task work',
  );
  if (status) {
    throw new Error('Commit or remove outstanding Git changes in the box before landing.');
  }

  return guestCandidate(vm, ref);
};

/**
 * Resolves `ref` inside `/work` to a validated full Git commit object ID.
 */
const guestCandidate = (vm: GitVm, ref: string): string =>
  objectId(
    runGuestCommand(
      vm,
      [...GUEST_GIT, 'rev-parse', '--verify', `${ref}^{commit}`],
      'resolve the Git task branch',
    ).trim(),
  );

/**
 * Allocates a temporary bundle transfer directory under `/tmp` inside the guest and validates its
 * path against `GUEST_BUNDLE_PATTERN` before returning it.
 */
const guestScratch = (vm: GitVm): string => {
  const path = runGuestCommand(
    vm,
    ['mktemp', '-d', '/tmp/abx-git.XXXXXXXX'],
    'prepare Git transfer',
  ).trim();
  if (!GUEST_BUNDLE_PATTERN.test(path)) {
    throw new Error('Guest returned an invalid Git transfer directory.');
  }

  return path;
};

/**
 * Best-effort removal of a validated guest transfer directory under `/tmp`.
 */
const removeGuestScratch = (vm: GitVm, guest: string): void => {
  vm.exec(['rm', '-rf', '--', guest], { cwd: GUEST_WORK_DIR });
};

/**
 * Executes a command in the guest `/work` directory and returns its stdout, throwing a redacted
 * error containing only the operation label and exit code on non-zero exit.
 */
const runGuestCommand = (vm: GitVm, args: ReadonlyArray<string>, operation: string): string => {
  const result = vm.exec(args, { cwd: GUEST_WORK_DIR });
  if (result.code !== 0) {
    throw new Error(`Could not ${operation} inside the box (exit ${result.code}).`);
  }

  return result.stdout;
};
