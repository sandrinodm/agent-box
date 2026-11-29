import type { GitLocation } from './git-command.ts';
import type { LandingMode } from './landing-mode.ts';

import { reviewStale } from './errors.ts';
import { git, gitResult } from './git-command.ts';
import { objectId, writeEmptyTree } from './repository.ts';
import { inspectTree } from './tree.ts';

/**
 * Prepare a checked result in the bare stage. Merge and squash compute the real merged tree with
 * attributes disabled. Conflicts are refused before creating any reviewed result.
 */
export const prepareResult = (
  stage: GitLocation,
  mode: LandingMode,
  destination: string,
  candidate: string,
): string => {
  if (mode === 'fast-forward') {
    return candidate;
  }

  if (isAncestor(stage, candidate, destination)) {
    return mode === 'squash' ? commitTree(stage, destination) : destination;
  }

  const result = gitResult({ ...stage, attributeTree: writeEmptyTree(stage) }, [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    destination,
    candidate,
  ]);
  if (result.code !== 0) {
    throw new Error(
      'Git cannot prepare a conflict-free landing result. ' +
        'Resolve the changes in the box before reviewing again.',
    );
  }

  const tree = objectId(result.text.trim());
  if (mode === 'squash') {
    inspectTree(stage, tree);
    return tree;
  }

  const commit = objectId(
    git(stage, [
      'commit-tree',
      tree,
      '-p',
      destination,
      '-p',
      candidate,
      '-m',
      'Merge agent-box task',
    ]).trim(),
  );
  validateResult(stage, mode, { destination, candidate, result: commit });
  return commit;
};

/**
 * The three commits a landing result is checked against.
 */
export type LandingCommits = {
  /**
   * Destination branch tip the result must build on.
   */
  readonly destination: string;

  /**
   * Reviewed guest commit being landed.
   */
  readonly candidate: string;

  /**
   * Prepared commit (or, for a squash, tree) that would become the new destination tip.
   */
  readonly result: string;
};

/**
 * Verify that a prepared result has the parents promised by its mode and a safe complete tree.
 */
export const validateResult = (
  stage: GitLocation,
  mode: LandingMode,
  { destination, candidate, result }: LandingCommits,
): void => {
  if (mode === 'fast-forward') {
    if (result !== candidate || !isAncestor(stage, destination, result)) {
      throw new Error(
        'The reviewed change cannot fast-forward the destination. ' +
          'Review a merge or squash to integrate divergent history.',
      );
    }

    return;
  }

  if (mode === 'squash') {
    if (git(stage, ['cat-file', '-t', result]).trim() !== 'tree') {
      throw resultChanged();
    }

    inspectTree(stage, result);
    return;
  }

  if (result === destination && isAncestor(stage, candidate, destination)) {
    return;
  }

  const expected = `${result} ${destination} ${candidate}`;
  const actual = git(stage, ['rev-list', '--parents', '-n', '1', result]).trim();
  if (actual !== expected) {
    throw resultChanged();
  }

  inspectTree(stage, result);
};

/**
 * Resolve the tree of an exact commit for detecting a no-op squash.
 */
export const commitTree = (stage: GitLocation, commit: string): string =>
  objectId(git(stage, ['rev-parse', `${commit}^{tree}`]).trim());

/**
 * Build the stale-review error thrown when a staged result object fails its expected type or
 * parent-commit check.
 */
const resultChanged = (): Error => reviewStale('The prepared result changed.');

/**
 * Report whether `base` is an ancestor of `commit` in `location` via `git merge-base
 * --is-ancestor`.
 */
const isAncestor = (location: GitLocation, base: string, commit: string): boolean =>
  gitResult(location, ['merge-base', '--is-ancestor', base, commit]).code === 0;
