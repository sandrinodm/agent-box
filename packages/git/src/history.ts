import type { ChangedPath } from './changes.ts';
import type { GitLocation } from './git-command.ts';

import { changedPaths, diffBetween, safeDisplay, safePathDisplay } from './changes.ts';
import { git } from './git-command.ts';
import { objectId, writeEmptyTree } from './repository.ts';
import { checkDeadline, inspectTree } from './tree.ts';

/**
 * Combined UTF-8 byte ceiling across rendered patch and stat buffers for newly reachable history.
 */
const MAX_HISTORY_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Wall-clock deadline in milliseconds for inspecting and rendering newly reachable history.
 */
const HISTORY_TIMEOUT_MS = 60_000;

/**
 * Error message thrown when walking newly reachable history exceeds `HISTORY_TIMEOUT_MS`.
 */
const HISTORY_TIMEOUT_MESSAGE = 'Newly reachable Git history exceeded the review time limit.';

/**
 * Section heading prepended to non-empty rendered history patch and stat outputs.
 */
const HISTORY_HEADING = 'Newly reachable Git history\n';

/**
 * Minimal commit metadata parsed from `git log --format=%H %T %P`.
 */
type Commit = {
  /**
   * Full canonical commit object ID.
   */
  readonly id: string;

  /**
   * Full canonical root tree object ID of the commit.
   */
  readonly tree: string;

  /**
   * Full canonical parent commit IDs in Git parent order (empty for a root commit).
   */
  readonly parents: ReadonlyArray<string>;
};

/**
 * Rendered review sections and execution-sensitive paths collected from newly reachable commits.
 */
type History = {
  /**
   * Display-safe unified patch output with `HISTORY_HEADING`, or empty string if no commits were
   * walked.
   */
  readonly patch: string;

  /**
   * Display-safe path status summary with `HISTORY_HEADING`, or empty string if no commits were
   * walked.
   */
  readonly stat: string;

  /**
   * Deduplicated display-safe paths that were execution-sensitive relative to any parent.
   */
  readonly executablePaths: Array<string>;
};

/**
 * Callbacks invoked while `walkHistory` traverses newly reachable commits in topological order.
 */
type HistoryVisitor = {
  /**
   * Invoked once per commit after its tree passes `inspectTree`.
   */
  readonly onCommit?: (commit: Commit) => void;

  /**
   * Invoked for each parent-to-commit diff (or empty-tree-to-commit diff for root commits).
   */
  readonly onParent: (change: ParentChange) => void;
};

/**
 * Path changes between one parent tree (or the empty tree) and a newly reachable commit.
 */
type ParentChange = {
  /**
   * Parent commit ID, or the empty tree ID when `commit.parents` is empty.
   */
  readonly parent: string;

  /**
   * Newly reachable commit being compared against `parent`.
   */
  readonly commit: Commit;

  /**
   * Changed paths and execution classifications between `parent` and `commit.id`.
   */
  readonly paths: ReadonlyArray<ChangedPath>;
};

/**
 * Mutable accumulator enforcing `MAX_HISTORY_OUTPUT_BYTES` while rendering history output.
 */
type Output = {
  /**
   * Accumulated patch chunks in commit order.
   */
  readonly patch: Array<string>;

  /**
   * Accumulated stat chunks in commit order.
   */
  readonly stat: Array<string>;

  /**
   * Running UTF-8 byte count across both `patch` and `stat`.
   */
  bytes: number;
};

/**
 * Inspect every tree newly reachable from the destination, including side branches and merge
 * commits, and return the execution-sensitive paths changed relative to any parent. The caller
 * skips this for squash, which imports only the resulting tree.
 */
export const inspectHistory = (
  location: GitLocation,
  destination: string,
  result: string,
): Array<string> => {
  const executablePaths = new Set<string>();
  walkHistory(location, destination, result, {
    onParent: ({ paths }) => collectExecutablePaths(executablePaths, paths),
  });
  return [...executablePaths];
};

/**
 * Inspect the same history as `inspectHistory` and also render a bounded patch and stat listing.
 * Changes are reported relative to each parent so reverted and merge-only paths stay visible.
 */
export const renderHistory = (
  location: GitLocation,
  destination: string,
  result: string,
): History => {
  const output: Output = { patch: [], stat: [], bytes: 0 };
  const executablePaths = new Set<string>();
  walkHistory(location, destination, result, {
    onCommit: (commit) => {
      const summary = commitSummary(location, commit.id);
      appendOutput(output, summary, summary);
    },
    onParent: (change) => {
      collectExecutablePaths(executablePaths, change.paths);
      appendParentDiff(output, location, change);
    },
  });
  return {
    patch: withHeading(output.patch),
    stat: withHeading(output.stat),
    executablePaths: [...executablePaths],
  };
};

/**
 * Walks every commit reachable from `result` and not from `destination` in reverse topological
 * order, validating each unique tree and invoking `visitor` within `HISTORY_TIMEOUT_MS`.
 */
const walkHistory = (
  location: GitLocation,
  destination: string,
  result: string,
  visitor: HistoryVisitor,
): void => {
  const deadline = Date.now() + HISTORY_TIMEOUT_MS;
  const checkedTrees = new Set<string>();
  for (const commit of readCommits(location, destination, result)) {
    checkDeadline(deadline, HISTORY_TIMEOUT_MESSAGE);
    if (!checkedTrees.has(commit.tree)) {
      inspectTree(location, commit.tree);
      checkedTrees.add(commit.tree);
    }

    visitor.onCommit?.(commit);
    for (const parent of parentsForDiff(location, commit.parents)) {
      checkDeadline(deadline, HISTORY_TIMEOUT_MESSAGE);
      visitor.onParent({ parent, commit, paths: changedPaths(location, parent, commit.id) });
    }
  }
};

/**
 * Adds display-safe paths for every execution-sensitive entry in `paths` to `result`.
 */
const collectExecutablePaths = (result: Set<string>, paths: ReadonlyArray<ChangedPath>): void => {
  for (const change of paths) {
    if (change.executable) {
      result.add(safePathDisplay(change.path));
    }
  }
};

/**
 * Lists commits in `result ^destination` in reverse topological order with validated object IDs.
 */
const readCommits = (location: GitLocation, destination: string, result: string): Array<Commit> => {
  const log = git(location, [
    'log',
    '--no-show-signature',
    '--format=%H %T %P',
    '--reverse',
    '--topo-order',
    result,
    `^${destination}`,
    '--',
  ]).trimEnd();
  if (!log) {
    return [];
  }

  return log.split('\n').map((line) => {
    const [id, tree, ...parents] = line.trimEnd().split(' ');
    return { id: objectId(id ?? ''), tree: objectId(tree ?? ''), parents: parents.map(objectId) };
  });
};

/**
 * Formats a commit's `fuller` header escaped for terminal display.
 */
const commitSummary = (location: GitLocation, id: string): string => {
  const summary = git(location, [
    'show',
    '--no-patch',
    '--no-show-signature',
    '--format=fuller',
    id,
  ]);
  return `${safeDisplay(summary)}\n`;
};

/**
 * Returns `parents` when non-empty, or writes and returns the empty tree ID for a root commit.
 */
const parentsForDiff = (
  location: GitLocation,
  parents: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (parents.length > 0) {
    return parents;
  }

  return [writeEmptyTree(location)];
};

/**
 * Appends the display-safe patch and status listing for one parent-to-commit comparison to
 * `output`.
 */
const appendParentDiff = (output: Output, location: GitLocation, change: ParentChange): void => {
  const { parent, commit, paths } = change;
  const title =
    commit.parents.length === 0 ? 'Changes from the empty tree' : `Changes from ${parent}`;
  const listing =
    paths.length > 0
      ? paths.map(({ status, path }) => `  ${status} ${safePathDisplay(path)}\n`).join('')
      : '  No path changes.\n';
  const patch = safeDisplay(diffBetween(location, parent, commit.id, ['--patch']));
  appendOutput(output, `${title}\n${patch || listing}\n`, `${title}\n${listing}\n`);
};

/**
 * Appends patch and stat chunks to `output`, throwing if the combined size exceeds
 * `MAX_HISTORY_OUTPUT_BYTES`.
 */
const appendOutput = (output: Output, patch: string, stat: string): void => {
  output.bytes += Buffer.byteLength(patch) + Buffer.byteLength(stat);
  if (output.bytes > MAX_HISTORY_OUTPUT_BYTES) {
    throw new Error('Newly reachable Git history exceeds the review output limit.');
  }

  output.patch.push(patch);
  output.stat.push(stat);
};

/**
 * Joins rendered history chunks under `HISTORY_HEADING`, or returns an empty string when empty.
 */
const withHeading = (parts: ReadonlyArray<string>): string =>
  parts.length > 0 ? `${HISTORY_HEADING}\n${parts.join('')}` : '';
