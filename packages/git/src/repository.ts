import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { GitLocation } from './git-command.ts';

import { git, gitFailure, gitResult } from './git-command.ts';

/**
 * Matches a complete lowercase hexadecimal SHA-1 (40-char) or SHA-256 (64-char) Git object ID.
 */
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Hex digits in a SHA-1 object ID; SHA-256 IDs have 64.
 */
const SHA1_ID_LENGTH = 40;

/**
 * Allowed characters for a box name used as the leaf segment of a guest task branch ref.
 */
const BOX_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/**
 * Fully qualified ref namespace prefix for local Git branches.
 */
const BRANCH_PREFIX = 'refs/heads/';

/**
 * Local branch prefix reserved for guest task branches (`refs/heads/agent/<box>`).
 */
const TASK_REF_PREFIX = `${BRANCH_PREFIX}agent/`;

/**
 * Exact number of newline-delimited lines expected from the `git rev-parse` metadata probe.
 */
const REPOSITORY_FIELDS = 6;

/**
 * Standard Git exit status for fatal errors such as missing repositories or bare checkouts.
 */
const GIT_FATAL_EXIT = 128;

/**
 * Exit status returned by `git rev-parse --verify` when a revision cannot be resolved.
 */
const GIT_UNRESOLVED_REVISION = 1;

/**
 * Exit status returned by `git show-ref --exists` when the queried ref does not exist.
 */
const GIT_MISSING_REF = 2;

/**
 * Git exits with a usage error when show-ref does not recognize --exists.
 */
const GIT_USAGE_EXIT = 129;

/**
 * The canonical paths, object format, and exact current commit of a host Git checkout.
 */
export type Repository = {
  /**
   * Realpath-resolved working-tree root directory of the checkout.
   */
  readonly root: string;

  /**
   * Realpath-resolved `.git` directory for this worktree.
   */
  readonly gitDir: string;

  /**
   * Realpath-resolved shared Git directory across linked worktrees.
   */
  readonly commonDir: string;

  /**
   * Realpath-resolved Git object database directory (`objects`).
   */
  readonly objects: string;

  /**
   * Complete object ID of the current `HEAD` commit.
   */
  readonly base: string;

  /**
   * Fully qualified local branch name (`refs/heads/...`), or `null` when `HEAD` is detached.
   */
  readonly branch: string | null;

  /**
   * Hash algorithm used by the repository's object store.
   */
  readonly format: 'sha1' | 'sha256';
};

/**
 * Discover a committed checkout without invoking working-tree helpers. Rejects shallow clones.
 */
export const inspectRepository = (cwd: string): Repository =>
  readRepository(repositoryMetadata(cwd));

/**
 * Return a committed checkout, or null for a directory outside Git. Invalid checkouts still fail.
 */
export const findRepository = (cwd: string): Repository | null => {
  // Plain directories can open scratch boxes even on hosts without the Git executable.
  if (!hasRepositoryMetadata(cwd)) {
    return null;
  }

  const repository = inspectRepository(cwd);
  if (hasRepositoryMetadata(cwd, repository.root)) {
    throw new Error('Git skipped a nested checkout with invalid .git metadata.');
  }

  return repository;
};

/**
 * Validate a complete canonical Git object ID before it crosses a process or storage boundary.
 */
export const objectId = (value: string): string => {
  if (!OBJECT_ID_PATTERN.test(value)) {
    throw new Error('Expected a complete Git object ID.');
  }

  return value;
};

/**
 * Return the object format a complete object ID belongs to, judged by its length. Throws for
 * anything that is not a complete object ID.
 */
export const objectFormat = (value: string): Repository['format'] =>
  objectId(value).length === SHA1_ID_LENGTH ? 'sha1' : 'sha256';

/**
 * Report whether a complete object ID names a commit in the repository's object store. Throws for
 * an incomplete ID; an ID of the other object format is never a commit there.
 */
export const hasCommit = (repo: Repository, commit: string): boolean =>
  objectFormat(commit) === repo.format &&
  gitResult({ cwd: repo.root, gitDir: repo.gitDir }, ['cat-file', '-e', `${commit}^{commit}`])
    .code === 0;

/**
 * Write the empty tree into the object store of a location and return its ID. Used as the parent of
 * root commits and as an attribute source that disables every attribute.
 */
export const writeEmptyTree = (location: GitLocation): string =>
  objectId(git(location, ['hash-object', '-w', '-t', 'tree', '--stdin']).trim());

/**
 * Return the only guest task ref accepted from a named box.
 */
export const taskRef = (box: string): string => {
  if (!BOX_NAME_PATTERN.test(box)) {
    throw new Error('Invalid Git task name.');
  }

  return requireBranch('/', `${TASK_REF_PREFIX}${box}`);
};

/**
 * Check that a ref belongs to a named task branch and return its canonical spelling.
 */
export const requireTaskRef = (ref: string): string => {
  if (!ref.startsWith(TASK_REF_PREFIX)) {
    throw new Error('Expected a Git task branch.');
  }

  return taskRef(ref.slice(TASK_REF_PREFIX.length));
};

/**
 * Return a syntactically valid, fully qualified local branch or throw.
 */
export const requireBranch = (cwd: string, ref: string): string => {
  if (!ref.startsWith(BRANCH_PREFIX) || gitResult({ cwd }, ['check-ref-format', ref]).code !== 0) {
    throw new Error('Expected a valid local Git branch.');
  }

  return ref;
};

/**
 * Run `git rev-parse` in `cwd` to collect absolute checkout paths, shallow status, and object
 * format in a single subprocess call.
 */
const repositoryMetadata = (cwd: string): ReturnType<typeof gitResult> =>
  gitResult({ cwd }, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
    '--git-path',
    'objects',
    '--is-shallow-repository',
    '--show-object-format',
  ]);

/**
 * Parse and validate `repositoryMetadata` output, resolve `HEAD` and its branch, and return a
 * realpath-normalized `Repository`. Throws on shallow clones, unsupported formats, or unborn HEAD.
 */
const readRepository = (metadata: ReturnType<typeof gitResult>): Repository => {
  if (metadata.code !== 0) {
    throw checkoutFailure(metadata.code, metadata.stderr);
  }

  const fields = metadata.text.trimEnd().split('\n');
  if (fields.length !== REPOSITORY_FIELDS) {
    throw invalidRepository();
  }

  const [root, gitDir, commonDir, objects, shallow, format] = fields;
  if (!root || !gitDir || !commonDir || !objects) {
    throw invalidRepository();
  }

  if (shallow !== 'false') {
    throw new Error('A shallow Git checkout cannot seed a box.');
  }

  if (format !== 'sha1' && format !== 'sha256') {
    throw new Error('Unsupported Git object format.');
  }

  const location = { cwd: root, gitDir };
  const branch = resolveBranch(location);
  const base = resolveBase(location, branch);
  return {
    root: realpathSync(root),
    gitDir: realpathSync(gitDir),
    commonDir: realpathSync(commonDir),
    objects: realpathSync(objects),
    base,
    branch,
    format,
  };
};

/**
 * Build the generic error thrown when `git rev-parse` returns malformed or incomplete fields.
 */
const invalidRepository = (): Error =>
  new Error('Git did not return a committed checkout with unambiguous paths.');

/**
 * Translate a non-zero `git rev-parse` exit into a user-facing checkout error when stderr reports a
 * missing repository or bare checkout, falling back to `gitFailure`.
 */
const checkoutFailure = (code: number | null, stderr: string): Error => {
  if (code !== GIT_FATAL_EXIT) {
    return gitFailure('rev-parse', code);
  }

  const fatal = fatalLine(stderr);
  if (fatal.startsWith('fatal: not a git repository (')) {
    return new Error(
      'No Git checkout found in the current directory. ' +
        'Change to a project directory with a Git commit and rerun the command.',
    );
  }

  if (
    fatal.startsWith('fatal: this operation must be run in a work tree') ||
    fatal.startsWith('fatal: cannot use bare repository ')
  ) {
    return new Error(
      'A Git working tree is required. ' +
        'Change to a checkout with a Git commit and rerun the command.',
    );
  }

  return gitFailure('rev-parse', code);
};

/**
 * Extract the first `fatal: ` diagnostic line from Git stderr, or return an empty string.
 */
const fatalLine = (stderr: string): string =>
  stderr.split('\n').find((line) => line.startsWith('fatal: ')) ?? '';

/**
 * Walk upward from `cwd` (stopping at `checkoutRoot` if given) and report whether any ancestor
 * contains a `.git` entry or bare-repository layout.
 */
const hasRepositoryMetadata = (cwd: string, checkoutRoot?: string): boolean => {
  let directory = realpathSync(cwd);
  while (directory !== checkoutRoot) {
    // Git can skip a damaged .git directory. An unreadable or dangling .git entry is significant.
    if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false }) !== undefined) {
      return true;
    }

    if (checkoutRoot === undefined && hasBareRepositoryMetadata(directory)) {
      return true;
    }

    const parent = dirname(directory);
    if (parent === directory) {
      break;
    }

    directory = parent;
  }

  return false;
};

/**
 * Report whether `directory` looks like a bare Git repository (`HEAD`, `objects/`, and `refs/` or
 * `reftable/`).
 */
const hasBareRepositoryMetadata = (directory: string): boolean => {
  const head = lstatSync(join(directory, 'HEAD'), { throwIfNoEntry: false });
  if (!head?.isFile() && !head?.isSymbolicLink()) {
    return false;
  }

  const objects = statSync(join(directory, 'objects'), { throwIfNoEntry: false });
  if (!objects?.isDirectory()) {
    return false;
  }

  const refs = statSync(join(directory, 'refs'), { throwIfNoEntry: false });
  const reftable = statSync(join(directory, 'reftable'), { throwIfNoEntry: false });
  return refs?.isDirectory() === true || reftable?.isDirectory() === true;
};

/**
 * Resolve `HEAD` to its validated local branch ref, returning `null` when detached and throwing if
 * `git symbolic-ref` fails unexpectedly.
 */
const resolveBranch = (location: GitLocation): string | null => {
  const branch = gitResult(location, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']);
  if (branch.code === 0) {
    return requireBranch(location.cwd, branch.text.trimEnd());
  }

  if (branch.code === 1) {
    return null;
  }

  throw new Error('Git could not resolve the destination branch.');
};

/**
 * Resolve `HEAD^{commit}` to a validated object ID, throwing a dedicated message when `branch` is
 * an unborn branch with no commits yet.
 */
const resolveBase = (location: GitLocation, branch: string | null): string => {
  const head = gitResult(location, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code === 0) {
    return objectId(head.text.trimEnd());
  }

  if (head.code !== GIT_UNRESOLVED_REVISION) {
    throw gitFailure('rev-parse', head.code);
  }

  if (branch !== null && isMissingBranch(location, branch)) {
    throw new Error(
      'The current Git branch has no commits. ' +
        'Make an initial commit or switch to a branch with commits, then rerun the command.',
    );
  }

  throw new Error('Git could not resolve HEAD to a commit. Run git status for details.');
};

/**
 * Distinguish an unborn branch from a ref that exists but cannot resolve to a commit.
 */
const isMissingBranch = (location: GitLocation, branch: string): boolean => {
  const exists = gitResult(location, ['show-ref', '--exists', '--', branch]);
  if (exists.code !== GIT_USAGE_EXIT) {
    return exists.code === GIT_MISSING_REF;
  }

  // Older Git lacks --exists. Both probes return 1 for an absent ref. Verification detects
  // a missing object, and symbolic-ref distinguishes a dangling, malformed or unreadable ref.
  return (
    gitResult(location, ['show-ref', '--verify', '--quiet', '--', branch]).code === 1 &&
    gitResult(location, ['symbolic-ref', '--quiet', '--no-recurse', branch]).code === 1
  );
};
