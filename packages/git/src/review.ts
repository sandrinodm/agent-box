import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { FileStat } from './changes.ts';
import type { GitLocation } from './git-command.ts';
import type { LandingMode } from './landing-mode.ts';
import type { Repository } from './repository.ts';

import { BASE_REF, createBaseBundle, importBundle, initBare } from './bundle.ts';
import { diffBetween, executableChanges, fileStats, safeDisplay } from './changes.ts';
import { reviewStale } from './errors.ts';
import { git, gitResult } from './git-command.ts';
import { renderHistory } from './history.ts';
import { isLandingMode } from './landing-mode.ts';
import { objectId, requireBranch, requireTaskRef } from './repository.ts';
import { prepareResult } from './result.ts';
import { inspectTree } from './tree.ts';

/**
 * Host staging ref published only after the examined candidate passes validation.
 */
const CANDIDATE_REF = 'refs/agent-box/candidate';

/**
 * The separately pinned landing result held by the private staging repo.
 */
export const RESULT_REF = 'refs/agent-box/result';

/**
 * Staging ref pinning the host destination tip commit captured when the review was prepared.
 */
const DESTINATION_REF = 'refs/agent-box/destination';

/**
 * Filename inside the bare staging repository that stores the serialized `ReviewToken`.
 */
const REVIEW_FILE = 'agent-box-review';

/**
 * Versioned header line identifying the serialized review token format.
 */
const REVIEW_FORMAT = 'agent-box-review 2';

/**
 * Exact number of newline-split elements in a valid serialized review file (7 fields plus trailing
 * empty string).
 */
const REVIEW_LINES = 8;

/**
 * POSIX mode used when creating the parent directory that holds private staging repositories.
 */
const PRIVATE_DIRECTORY_MODE = 0o700;

/**
 * POSIX mode used when writing the serialized review token file inside the staging repository.
 */
const PRIVATE_FILE_MODE = 0o600;

/**
 * Maximum accepted byte length for `REVIEW_FILE` before rejecting it as damaged state.
 */
const MAX_REVIEW_BYTES = 4096;

/**
 * The immutable commit and destination evidence recorded by a successful review.
 */
export type ReviewToken = {
  /**
   * Complete object ID of the base commit the guest task branched from.
   */
  readonly base: string;

  /**
   * Complete object ID of the validated guest candidate commit under review.
   */
  readonly candidate: string;

  /**
   * Landing strategy (`fast-forward`, `merge`, or `squash`) authorized by this review.
   */
  readonly mode: LandingMode;

  /**
   * Complete object ID of the prepared landing commit (or merged tree for `squash`).
   */
  readonly result: string;

  /**
   * Fully qualified local host branch ref (`refs/heads/...`) targeted by the landing.
   */
  readonly destRef: string;

  /**
   * Complete object ID of `destRef` at review time, checked again before landing.
   */
  readonly expectedDestTip: string;
};

/**
 * The reviewed tuple, bounded escaped diff and stat, and changed execution-sensitive paths.
 */
export type GitReview = {
  /**
   * Immutable commit and destination evidence persisted in the staging repository.
   */
  readonly token: ReviewToken;

  /**
   * Terminal-safe patch text for the landing result, with newly reachable commit history appended
   * for non-squash modes.
   */
  readonly diff: string;

  /**
   * Terminal-safe diffstat summary matching `diff`.
   */
  readonly stat: string;

  /**
   * The lines added and removed per file between the destination and the result.
   */
  readonly files: ReadonlyArray<FileStat>;

  /**
   * The number of guest commits under review: those on the candidate since the base.
   */
  readonly commits: number;

  /**
   * Deduplicated repository-relative paths whose changes affect executable files, scripts, or
   * build/hook metadata.
   */
  readonly executablePaths: ReadonlyArray<string>;
};

/**
 * One host-observed task ref and its bounded bundle, omitted only for an unchanged base.
 */
export type CandidateInput = {
  /**
   * Complete object ID of the base commit seeded into the guest box.
   */
  readonly base: string;

  /**
   * Guest task branch ref (`refs/heads/agent/<box>`) expected inside the inbound bundle.
   */
  readonly ref: string;

  /**
   * Complete object ID of the guest tip commit to validate and stage.
   */
  readonly candidate: string;

  /**
   * Path to the inbound Git bundle transferred from the guest, or `null` when `candidate === base`.
   */
  readonly bundle: string | null;
};

/**
 * What to review: the host-observed candidate, the presenter that must succeed before the review is
 * authorized, and the landing mode (fast-forward by default).
 */
export type ReviewRequest = {
  /**
   * Host-observed base commit, task ref, candidate tip, and optional inbound bundle.
   */
  readonly input: CandidateInput;

  /**
   * Callback invoked to show the review to the user; if it throws, the staging repo is discarded.
   */
  readonly present: (review: GitReview) => void;

  /**
   * Desired landing mode; defaults to `'fast-forward'` when omitted.
   */
  readonly mode?: LandingMode;
};

/**
 * Parameters for importing and pinning the host destination tip commit inside a staging repository.
 */
type PinDestinationOptions = {
  /**
   * Host checkout providing the destination commit object when it differs from `base`.
   */
  readonly repo: Repository;

  /**
   * Temporary working directory where an intermediate destination bundle may be created.
   */
  readonly working: string;

  /**
   * Bare staging repository receiving the destination objects and `DESTINATION_REF` update.
   */
  readonly location: GitLocation;

  /**
   * Base commit ID already imported into `location`.
   */
  readonly base: string;

  /**
   * Host destination tip commit ID to pin at `DESTINATION_REF`.
   */
  readonly destination: string;
};

/**
 * Stage a single task commit in a fresh independent bare repo. Publish the bare repo and its review
 * after object, ancestry and whole-tree checks pass and the presenter completes successfully.
 */
export const reviewCandidate = (
  repo: Repository,
  stagingPath: string,
  request: ReviewRequest,
): GitReview => {
  const { input, present, mode = 'fast-forward' } = request;
  const destRef = repo.branch;
  if (!destRef) {
    throw new Error('Check out a local destination branch before reviewing box changes.');
  }

  const base = objectId(input.base);
  const candidate = objectId(input.candidate);
  const ref = requireTaskRef(input.ref);
  const stageParent = dirname(stagingPath);
  mkdirSync(stageParent, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const working = mkdtempSync(join(stageParent, '.abx-stage-'));
  try {
    const location = prepareStage(repo, working, { ...input, base, candidate, ref });
    const expectedDestTip = repo.base;
    pinDestination({ repo, working, location, base, destination: expectedDestTip });
    const result = prepareResult(location, mode, expectedDestTip, candidate);
    git(location, ['update-ref', '--no-deref', RESULT_REF, result]);
    const token = { base, candidate, destRef, expectedDestTip, mode, result };
    const review = describeReview(location, token);
    present(review);

    writeFileSync(join(location.gitDir, REVIEW_FILE), encodeReview(token), {
      mode: PRIVATE_FILE_MODE,
      flag: 'wx',
    });
    installStage(location.gitDir, stagingPath);
    return review;
  } finally {
    rmSync(working, { recursive: true, force: true });
  }
};

/**
 * Read the last reviewed tuple from a private host-owned staging repo and reject damaged state.
 */
export const readReview = (repo: Repository, stagingPath: string): ReviewToken => {
  const location = stageLocation(stagingPath);
  const file = join(stagingPath, REVIEW_FILE);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size < 1 || info.size > MAX_REVIEW_BYTES) {
    throw invalidReview();
  }

  const lines = readFileSync(file, 'utf8').split('\n');
  const [format, base, candidate, destRef, expectedDestTip, mode, result, end] = lines;
  if (format !== REVIEW_FORMAT || lines.length !== REVIEW_LINES || end !== '') {
    throw invalidReview();
  }

  if (!base || !candidate || !destRef) {
    throw invalidReview();
  }

  if (!expectedDestTip || !result || !isLandingMode(mode)) {
    throw invalidReview();
  }

  assertPinned(location, CANDIDATE_REF, candidate);
  assertPinned(location, DESTINATION_REF, expectedDestTip);
  assertPinned(location, RESULT_REF, result);

  return {
    base: objectId(base),
    candidate: objectId(candidate),
    destRef: requireBranch(repo.root, destRef),
    expectedDestTip: objectId(expectedDestTip),
    mode,
    result: objectId(result),
  };
};

/**
 * Open a host-owned stage explicitly. Staging must never use Git object alternates.
 */
export const stageLocation = (stagingPath: string): GitLocation & { readonly gitDir: string } => {
  const stage = lstatSync(stagingPath, { throwIfNoEntry: false });
  if (!stage?.isDirectory()) {
    throw reviewStale('Git review staging is unavailable.');
  }

  const alternates = join(stagingPath, 'objects', 'info', 'alternates');
  const httpAlternates = join(stagingPath, 'objects', 'info', 'http-alternates');
  if (
    lstatSync(alternates, { throwIfNoEntry: false }) ||
    lstatSync(httpAlternates, { throwIfNoEntry: false })
  ) {
    throw new Error('Git staging cannot use object alternates.');
  }

  return { cwd: stagingPath, gitDir: stagingPath };
};

/**
 * Verify reachable integrity and ancestry, then inspect the entire materializable tree.
 */
export const validateCandidate = (location: GitLocation, base: string, candidate: string): void => {
  if (git(location, ['cat-file', '-t', candidate]).trim() !== 'commit') {
    throw new Error('Git candidate must identify a commit.');
  }

  if (gitResult(location, ['merge-base', '--is-ancestor', base, candidate]).code !== 0) {
    throw new Error('Git candidate does not descend from the selected base.');
  }

  git(location, ['fsck', '--strict', '--no-reflogs', candidate]);
  inspectTree(location, candidate);
};

/**
 * Initialize a fresh bare staging repository under `working`, import the host base and guest
 * candidate bundles, run `validateCandidate`, and pin `CANDIDATE_REF`.
 */
const prepareStage = (
  repo: Repository,
  working: string,
  input: CandidateInput,
): GitLocation & { readonly gitDir: string } => {
  const gitDir = join(working, 'staging.git');
  initBare(gitDir, repo.format);
  const location = { cwd: working, gitDir };
  const baseBundle = join(working, 'base.bundle');
  createBaseBundle(repo, baseBundle, input.base);
  if (importBundle(location, baseBundle, BASE_REF) !== input.base) {
    throw new Error('Git staging received an unexpected base commit.');
  }

  git(location, ['update-ref', '--no-deref', BASE_REF, input.base]);
  const inbound = input.bundle;
  if (inbound === null && input.candidate !== input.base) {
    throw new Error('Git candidate bundle is missing.');
  }

  if (inbound !== null && importBundle(location, inbound, input.ref) !== input.candidate) {
    throw reviewStale('Git candidate changed during transfer.');
  }

  validateCandidate(location, input.base, input.candidate);
  git(location, ['update-ref', '--no-deref', CANDIDATE_REF, input.candidate]);
  return location;
};

/**
 * Import the host destination tip into the staging repository when it differs from `base`, then pin
 * `DESTINATION_REF` to `destination`.
 */
const pinDestination = (options: PinDestinationOptions): void => {
  const { repo, working, location, base, destination } = options;
  if (destination !== base) {
    const bundle = join(working, 'destination.bundle');
    createBaseBundle(repo, bundle, destination);
    if (importBundle(location, bundle, BASE_REF) !== destination) {
      throw new Error('Git staging received an unexpected destination commit.');
    }
  }

  git(location, ['update-ref', '--no-deref', DESTINATION_REF, destination]);
};

/**
 * Verify that `ref` in the staging repository still resolves to `expected`, throwing a stale review
 * error if it drifted.
 */
const assertPinned = (location: GitLocation, ref: string, expected: string): void => {
  const pinned = git(location, ['rev-parse', '--verify', ref]).trim();
  if (pinned !== expected) {
    throw reviewStale('The staged Git review changed.');
  }
};

/**
 * Compute the escaped diff, diffstat, per-file line counts, commit count, and execution-sensitive
 * paths for a prepared `ReviewToken`.
 */
const describeReview = (location: GitLocation, token: ReviewToken): GitReview => {
  const { expectedDestTip, result } = token;
  const treeDiff = safeDisplay(diffBetween(location, expectedDestTip, result, ['--patch']));
  const treeStat = safeDisplay(diffBetween(location, expectedDestTip, result, ['--stat']));
  const treePaths = executableChanges(location, expectedDestTip, result);
  const files = fileStats(location, expectedDestTip, result);
  const range = `${token.base}..${token.candidate}`;
  const commits = Number(git(location, ['rev-list', '--count', range]).trim());
  const summary = { token, files, commits };
  if (token.mode === 'squash') {
    return { ...summary, diff: treeDiff, stat: treeStat, executablePaths: treePaths };
  }

  const history = renderHistory(location, expectedDestTip, result);
  return {
    ...summary,
    diff: appendHistory(treeDiff, history.patch),
    stat: appendHistory(treeStat, history.stat),
    executablePaths: [...new Set([...treePaths, ...history.executablePaths])],
  };
};

/**
 * Concatenate a tree diff/stat section with an optional newly-reachable history section, omitting
 * blank separators when either section is empty.
 */
const appendHistory = (tree: string, history: string): string => {
  if (!history) {
    return tree;
  }

  return tree ? `${tree}\n${history}` : history;
};

/**
 * Serialize `token` into the newline-delimited `REVIEW_FORMAT` text stored in `REVIEW_FILE`.
 */
const encodeReview = (token: ReviewToken): string => {
  const { base, candidate, destRef, expectedDestTip, mode, result } = token;
  return [REVIEW_FORMAT, base, candidate, destRef, expectedDestTip, mode, result, ''].join('\n');
};

/**
 * Replace `target` with the newly built staging repository at `fresh`, restoring the previous
 * staging directory from a temporary backup if the rename fails.
 */
const installStage = (fresh: string, target: string): void => {
  const previous = lstatSync(target, { throwIfNoEntry: false });
  if (!previous) {
    renameSync(fresh, target);
    return;
  }

  if (!previous.isDirectory()) {
    throw new Error('Git staging path is not a host directory.');
  }

  const backup = mkdtempSync(join(dirname(target), '.abx-stage-backup-'));
  const saved = join(backup, 'staging.git');
  renameSync(target, saved);
  try {
    renameSync(fresh, target);
  } catch (cause) {
    renameSync(saved, target);
    throw cause;
  }

  rmSync(backup, { recursive: true, force: true });
};

/**
 * Build the stale-review error thrown when `REVIEW_FILE` is missing, malformed, or out of bounds.
 */
const invalidReview = (): Error => reviewStale('Invalid Git review.');
