import type { GitLocation } from './git-command.ts';

import { git, gitResult } from './git-command.ts';
import { objectId } from './repository.ts';

/**
 * Matches the `<mode> <type> <object-id>` header prefix emitted by `git ls-tree -rzt`.
 */
const TREE_RECORD_PATTERN = /^(040000|100644|100755|120000|160000) (tree|blob|commit) ([0-9a-f]+)$/;

/**
 * Matches backslashes, replacement characters, Unicode control/format/default-ignorable code
 * points, and line/paragraph separators disallowed in tracked paths and symlink targets.
 */
const UNSAFE_PATH_CHARACTER = /[\\\uFFFD\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

/**
 * Matches folded path components that alias `.git` on case-insensitive or Windows filesystems
 * (trailing dots/spaces or `git~N` 8.3 short names).
 */
const DOT_GIT_ALIAS_PATTERN = /^(?:\.git[. ]*|git~[1-9][0-9]*)$/;

/**
 * Matches `.gitattributes` directives that invoke Git LFS `filter`, `diff`, or `merge` drivers.
 */
const LFS_ATTRIBUTE_PATTERN = /(?:^|\s)(?:filter|diff|merge)=lfs(?:\s|$)/m;

/**
 * Regex passed to `git grep` to detect Git LFS v1 pointer files anywhere in a commit tree.
 */
const LFS_POINTER_PATTERN = '^version https://git-lfs[.]github[.]com/spec/v1$';

/**
 * Path segments that cannot appear in a normalized Git tree path.
 */
const RESERVED_COMPONENTS = new Set(['', '.', '..']);

/**
 * Maximum allowed symlink target blob size in bytes before rejecting the entry.
 */
const MAX_SYMLINK_BYTES = 4096;

/**
 * Maximum chained symlink expansions allowed during `verifyLink` before assuming a cycle.
 */
const MAX_SYMLINK_HOPS = 40;

/**
 * Maximum allowed slash-separated path segments in any tracked tree entry.
 */
const MAX_PATH_COMPONENTS = 128;

/**
 * Wall-clock time budget in milliseconds for a single `inspectTree` pass.
 */
const TREE_INSPECTION_TIMEOUT_MS = 60_000;

/**
 * Error message thrown when `inspectTree` exceeds `TREE_INSPECTION_TIMEOUT_MS`.
 */
const TREE_TIMEOUT_MESSAGE = 'Git tree inspection exceeded its time limit.';

/**
 * Parsed entry from `git ls-tree -rzt --full-tree`.
 */
type TreeEntry = {
  /**
   * Six-digit octal Git mode (`040000`, `100644`, `100755`, `120000`, or `160000`).
   */
  readonly mode: string;

  /**
   * Validated complete object ID of the entry's blob, tree, or gitlink commit.
   */
  readonly id: string;

  /**
   * Validated repository-relative POSIX path of the entry.
   */
  readonly path: string;
};

/**
 * Validate all paths and record types in a commit before it is made available to the host checkout.
 */
export const inspectTree = (location: GitLocation, commit: string): void => {
  const deadline = Date.now() + TREE_INSPECTION_TIMEOUT_MS;
  const entries = readTree(location, objectId(commit));
  const paths = indexPaths(entries);
  const links = new Map<string, string>();
  for (const [key, entry] of paths) {
    checkDeadline(deadline, TREE_TIMEOUT_MESSAGE);
    const name = key.slice(key.lastIndexOf('/') + 1);
    if (entry.mode === '160000' || name === '.gitmodules') {
      throw new Error('Git submodules are unsupported.');
    }

    if (name === '.lfsconfig') {
      throw lfsUnsupported();
    }

    if (name === '.gitattributes') {
      inspectAttributes(location, entry);
    }

    if (entry.mode === '120000') {
      links.set(key, readLink(location, entry));
    }

    if (entry.mode === '040000' && isBareLayout(paths, key)) {
      throw new Error(`Tree contains a Git directory at ${entry.path}.`);
    }
  }

  if (isBareLayout(paths, '')) {
    throw new Error('Tree root contains a bare Git directory layout.');
  }

  for (const key of links.keys()) {
    checkDeadline(deadline, TREE_TIMEOUT_MESSAGE);
    verifyLink(paths, links, key);
  }

  checkDeadline(deadline, TREE_TIMEOUT_MESSAGE);
  verifyLfsPointers(location, commit);
};

/**
 * Search `commit` with `git grep --no-textconv` for Git LFS pointer headers and throw if any blob
 * matches or if the grep command fails unexpectedly.
 */
const verifyLfsPointers = (location: GitLocation, commit: string): void => {
  const pointers = gitResult(location, [
    'grep',
    '--quiet',
    '--no-textconv',
    '-e',
    LFS_POINTER_PATTERN,
    commit,
    '--',
  ]);
  if (pointers.code === 0) {
    throw lfsUnsupported();
  }

  if (pointers.code !== 1) {
    throw new Error('Git could not check for LFS pointers.');
  }
};

/**
 * Enumerate every tree and blob entry in `commit` via `git ls-tree -rzt --full-tree`, validating
 * each mode, object ID, and path.
 */
const readTree = (location: GitLocation, commit: string): Array<TreeEntry> => {
  const output = git(location, ['ls-tree', '-rzt', '--full-tree', commit]);
  const records = output.split('\0');
  records.pop();
  return records.map((record) => {
    const tab = record.indexOf('\t');
    const header = TREE_RECORD_PATTERN.exec(record.slice(0, tab));
    const mode = header?.[1];
    const id = header?.[3];
    if (tab < 0 || !mode || !id) {
      throw new Error('Git tree contains an unsupported file mode or invalid entry.');
    }

    const path = record.slice(tab + 1);
    validatePath(path);
    return { mode, id: objectId(id), path };
  });
};

/**
 * Enforce `MAX_PATH_COMPONENTS` and validate every slash-separated component of `path`.
 */
const validatePath = (path: string): void => {
  const parts = path.split('/');
  if (parts.length > MAX_PATH_COMPONENTS) {
    throw new Error(`Git path exceeds ${MAX_PATH_COMPONENTS} components.`);
  }

  for (const part of parts) {
    validateComponent(part);
  }
};

/**
 * Reject reserved segments, unsafe Unicode/control characters, and `.git` filesystem aliases in a
 * single path component.
 */
const validateComponent = (part: string): void => {
  if (RESERVED_COMPONENTS.has(part) || UNSAFE_PATH_CHARACTER.test(part)) {
    throw new Error('Tree contains a Git path with unsafe characters.');
  }

  if (DOT_GIT_ALIAS_PATTERN.test(foldPath(part))) {
    throw new Error('Tree contains an alias for Git repository metadata.');
  }
};

/**
 * Index `entries` by their case- and Unicode-folded paths, throwing if two entries collide on a
 * case-insensitive or NFD-normalizing filesystem.
 */
const indexPaths = (entries: ReadonlyArray<TreeEntry>): Map<string, TreeEntry> => {
  const paths = new Map<string, TreeEntry>();
  for (const entry of entries) {
    const key = foldPath(entry.path);
    if (paths.has(key)) {
      throw new Error(`Case or Unicode collision in Git tree at ${entry.path}.`);
    }

    paths.set(key, entry);
  }

  return paths;
};

/**
 * Normalize `path` to NFD and fold case (lower -> upper -> lower) to detect collisions across
 * macOS/Windows filesystems.
 */
const foldPath = (path: string): string =>
  path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFD');

/**
 * Verify that a `.gitattributes` entry is a regular file and does not configure Git LFS drivers.
 */
const inspectAttributes = (location: GitLocation, entry: TreeEntry): void => {
  if (entry.mode !== '100644' && entry.mode !== '100755') {
    throw new Error('Git attributes must be a regular file.');
  }

  const value = git(location, ['cat-file', 'blob', entry.id]);
  if (LFS_ATTRIBUTE_PATTERN.test(value)) {
    throw lfsUnsupported();
  }
};

/**
 * Read a symlink entry's target blob after enforcing `MAX_SYMLINK_BYTES`, rejecting absolute paths
 * and unsafe characters.
 */
const readLink = (location: GitLocation, entry: TreeEntry): string => {
  const size = Number(git(location, ['cat-file', '-s', entry.id]).trim());
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_SYMLINK_BYTES) {
    throw new Error(`Invalid symlink length at ${entry.path}.`);
  }

  const value = git(location, ['cat-file', 'blob', entry.id]);
  if (value.startsWith('/') || UNSAFE_PATH_CHARACTER.test(value)) {
    throw new Error(`Unsafe symlink target at ${entry.path}.`);
  }

  return value;
};

/**
 * Report whether the folded directory `folder` (empty string for tree root) contains a bare Git
 * repository layout (`HEAD` + `commondir`, or `HEAD` + `objects` + `refs`/`reftable`).
 */
const isBareLayout = (paths: Map<string, TreeEntry>, folder: string): boolean => {
  const prefix = folder ? `${folder}/` : '';
  const head = paths.get(`${prefix}head`);
  const common = paths.get(`${prefix}commondir`);
  if (head && common) {
    return true;
  }

  const objects = paths.get(`${prefix}objects`);
  const refs = paths.get(`${prefix}refs`);
  const reftable = paths.get(`${prefix}reftable`);
  return Boolean(head && objects && (refs || reftable));
};

/**
 * Pop one directory segment while traversing `..` in a symlink target, throwing if the link would
 * escape above the repository root.
 */
const popResolved = (resolved: Array<string>, key: string): void => {
  if (resolved.length === 0) {
    throw new Error(`Symlink escapes the Git worktree at ${key}.`);
  }

  resolved.pop();
};

/**
 * Validate and append one symlink path component, returning its folded lookup key and tracked tree
 * entry or throwing if the target does not match an exact tracked path.
 */
const resolveLinkComponent = (
  paths: Map<string, TreeEntry>,
  resolved: Array<string>,
  part: string,
  key: string,
): readonly [string, TreeEntry] => {
  validateComponent(part);
  resolved.push(part);
  const target = resolved.join('/');
  const folded = foldPath(target);
  const entry = paths.get(folded);
  if (entry?.path !== target) {
    throw new Error(`Symlink target does not match a tracked path at ${key}.`);
  }

  return [folded, entry];
};

/**
 * Fully resolve the symlink at folded path `key` within `paths` and `links`, rejecting worktree
 * escapes, untracked targets, cycles exceeding `MAX_SYMLINK_HOPS`, and links to the worktree root.
 */
const verifyLink = (
  paths: Map<string, TreeEntry>,
  links: Map<string, string>,
  key: string,
): void => {
  const resolved = (paths.get(key)?.path ?? '').split('/');
  resolved.pop();
  const remaining = (links.get(key) ?? '').split('/');
  let hops = 0;
  while (remaining.length > 0) {
    const part = remaining.shift();
    if (!part || part === '.') {
      continue;
    }

    if (part === '..') {
      popResolved(resolved, key);
      continue;
    }

    const [folded, entry] = resolveLinkComponent(paths, resolved, part, key);
    const link = links.get(folded);
    if (link !== undefined) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Symlink cycle or excessive indirection at ${key}.`);
      }

      resolved.pop();
      remaining.unshift(...link.split('/'));
      continue;
    }

    if (remaining.length > 0 && entry.mode !== '040000') {
      throw new Error(`Symlink target is outside the tracked tree at ${key}.`);
    }
  }

  if (resolved.length === 0) {
    throw new Error(`Symlink points to the Git worktree root at ${key}.`);
  }
};

/**
 * Build the standard error thrown whenever Git LFS configuration or pointers are detected.
 */
const lfsUnsupported = (): Error => new Error('Git LFS is unsupported.');

/**
 * Throw the given message once the wall-clock deadline (epoch milliseconds) has passed.
 */
export const checkDeadline = (deadline: number, message: string): void => {
  if (Date.now() >= deadline) {
    throw new Error(message);
  }
};
