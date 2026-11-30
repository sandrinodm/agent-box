import type { Repository } from '@agent-box/git';

import { systemToolPath } from '@agent-box/host-platform';
import { escapeOutput } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { Workspace } from '../../boxes/host.ts';
import type { WorkspaceRecord } from '../../workspaces/registry.ts';
import type { CommandContext } from '../command.ts';
import type { TuiRepoInfo } from './tui.types.ts';

import { resolveWorkspace } from '../../boxes/host.ts';
import { BRANCH_REF_PREFIX } from '../../boxes/names.ts';
import { formatError } from '../../output/errors.ts';
import { readMarker } from '../../workspaces/marker.ts';

/**
 * Fixed path to the system Git binary for read-only working tree status checks.
 */
const GIT_BINARY = '/usr/bin/git';

/**
 * Maximum time allowed for `git status --porcelain` before giving up.
 */
const GIT_STATUS_TIMEOUT_MS = 2000;

/**
 * Maximum output buffer size for `git status --porcelain`.
 */
const GIT_STATUS_MAX_BYTES = 262_144;

/**
 * Maximum size in bytes of a repository config file scanned for allowlisted stat flags.
 */
const MAX_REPO_CONFIG_BYTES = 65_536;

/**
 * Private directory mode used for temporary isolated Git probe directories.
 */
const TEMP_DIR_MODE = 0o700;

/**
 * Private file mode used for files created inside the temporary isolated Git directory.
 */
const TEMP_FILE_MODE = 0o600;

/**
 * Disables every content-conversion attribute even on Git versions that ignore `GIT_ATTR_SOURCE`.
 */
const DISABLED_ATTRIBUTES = '* !crlf !ident !filter !eol !text !working-tree-encoding\n';

/**
 * Complete canonical Git object ID (40-char SHA-1 or 64-char SHA-256).
 */
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * Safe non-executable `core.*` stat flags that may be copied from a repository's config file.
 */
const SAFE_CORE_FLAGS = new Set([
  'core.filemode',
  'core.autocrlf',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.symlinks',
]);

/**
 * Allowed literal values for boolean `core.*` stat flags.
 */
const BOOLEAN_FLAG_VALUES = new Set(['true', 'false']);

/**
 * Allowed literal values for `core.autocrlf`.
 */
const AUTOCRLF_FLAG_VALUES = new Set(['true', 'false', 'input']);

/**
 * Hardened Git arguments shared by read-only working-tree status probes.
 */
const STATUS_GIT_CONFIG_ARGS: ReadonlyArray<string> = [
  '--no-pager',
  '-c',
  'safe.bareRepository=explicit',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.commitGraph=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'status.submoduleSummary=false',
  '-c',
  'submodule.recurse=false',
];

/**
 * Base replacement environment for isolated read-only Git subprocesses.
 */
const BASE_GIT_ENV = {
  /**
   * Fixed minimal binary search path.
   */
  PATH: '/usr/bin:/bin',

  /**
   * Stable POSIX locale for machine-parsed Git output.
   */
  LC_ALL: 'C',

  /**
   * Ignores user-level Git configuration.
   */
  GIT_CONFIG_GLOBAL: '/dev/null',

  /**
   * Ignores system-level Git configuration.
   */
  GIT_CONFIG_SYSTEM: '/dev/null',

  /**
   * Ignores system-level Git attributes.
   */
  GIT_ATTR_NOSYSTEM: '1',

  /**
   * Prevents Git LFS smudge filters from running.
   */
  GIT_LFS_SKIP_SMUDGE: '1',

  /**
   * Disables replace refs during read-only inspection.
   */
  GIT_NO_REPLACE_OBJECTS: '1',

  /**
   * Prevents partial-clone lazy object fetches.
   */
  GIT_NO_LAZY_FETCH: '1',

  /**
   * Prevents Git from writing optional index locks.
   */
  GIT_OPTIONAL_LOCKS: '0',

  /**
   * Prevents Git from prompting on a controlling terminal.
   */
  GIT_TERMINAL_PROMPT: '0',
} as const satisfies Readonly<Record<string, string>>;

/**
 * Result of inspecting the launch directory as a Git checkout or scratch workspace.
 */
export type RepoReading = {
  /**
   * Resolved repository or scratch workspace info, or null when unavailable.
   */
  repo: TuiRepoInfo | null;

  /**
   * Explanation when the launch directory cannot hold boxes, or null.
   */
  reason: string | null;
};

/**
 * Resolves the current folder's Git or scratch metadata without creating a workspace marker.
 */
export function readRepoInfo(
  context: Pick<CommandContext, 'scratch'>,
  registry: ReadonlyMap<string, WorkspaceRecord>,
): RepoReading {
  let workspace: Workspace;
  try {
    workspace = resolveWorkspace({ scratch: context.scratch });
  } catch (error) {
    return { repo: null, reason: formatError(error) };
  }

  let workspaceId: string | undefined;
  try {
    workspaceId = readMarker(workspace.markerDirectory);
  } catch {
    workspaceId = undefined;
  }

  const warning = copyNotice(registry, workspaceId, workspace.path);
  if (workspace.kind === 'scratch') {
    return {
      repo: {
        kind: 'scratch',
        workspaceId,
        name: escapeOutput(basename(workspace.path)),
        workspacePath: workspace.path,
        checkoutPath: workspace.path,
        branch: null,
        head: null,
        dirtyCount: null,
        warning,
      },
      reason: null,
    };
  }

  return readGitRepoInfo(workspace.repo, workspace.path, workspaceId, warning);
}

/**
 * Counts NUL-delimited `git status --porcelain=v1 -z` entries, skipping rename source records.
 */
export function parsePorcelainCount(output: string): number {
  if (output.length === 0) {
    return 0;
  }

  const tokens = output.split('\0');
  let count = 0;
  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index];
    if (!entry) {
      continue;
    }

    count += 1;
    const x = entry[0];
    const y = entry[1];
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      index += 1;
    }
  }

  return count;
}

/**
 * Inspects a Git checkout's branch, base commit, and uncommitted path count.
 */
function readGitRepoInfo(
  repository: Repository,
  workspacePath: string,
  workspaceId: string | undefined,
  warning: string | undefined,
): RepoReading {
  const branch = repository.branch?.startsWith(BRANCH_REF_PREFIX)
    ? repository.branch.slice(BRANCH_REF_PREFIX.length)
    : repository.branch;
  return {
    repo: {
      kind: 'git',
      workspaceId,
      name: escapeOutput(basename(repository.root)),
      workspacePath,
      checkoutPath: repository.root,
      branch,
      head: repository.base,
      dirtyCount: countDirtyPaths(repository),
      warning,
    },
    reason: null,
  };
}

/**
 * Checks whether the current folder carries another checkout's workspace marker.
 */
function copyNotice(
  registry: ReadonlyMap<string, WorkspaceRecord>,
  workspaceId: string | undefined,
  currentPath: string,
): string | undefined {
  if (workspaceId === undefined) {
    return undefined;
  }

  const record = registry.get(workspaceId);
  if (record !== undefined && record.path !== currentPath) {
    return `Folder looks like a copy of ${escapeOutput(record.path)}.`;
  }

  return undefined;
}

/**
 * Counts uncommitted working-tree entries using an isolated temporary Git directory so repo-local
 * config, hooks, filters, and attributes cannot execute code or mutate the repository object
 * store.
 */
function countDirtyPaths(repository: Repository): number | null {
  if (!OBJECT_ID_PATTERN.test(repository.base)) {
    return null;
  }

  const indexPath = join(repository.gitDir, 'index');
  if (!isSafeIndexPath(indexPath)) {
    return null;
  }

  let tempRoot: string | undefined;
  try {
    const binary = systemToolPath(GIT_BINARY);
    tempRoot = mkdtempSync(join(tmpdir(), 'abx-git-status-'));
    chmodSync(tempRoot, TEMP_DIR_MODE);
    const controlledDir = join(tempRoot, 'controlled.git');
    const controlledObjects = prepareControlledGitDir(binary, controlledDir, repository);
    const emptyTree = writeIsolatedEmptyTree(binary, controlledDir, controlledObjects);
    if (emptyTree === null) {
      return null;
    }

    const result = spawnSync(
      binary,
      [
        ...STATUS_GIT_CONFIG_ARGS,
        `--git-dir=${controlledDir}`,
        `--work-tree=${repository.root}`,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=normal',
        '--ignore-submodules=all',
        '--no-renames',
      ],
      {
        cwd: repository.root,
        env: {
          ...BASE_GIT_ENV,
          GIT_OBJECT_DIRECTORY: controlledObjects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: repository.objects,
          GIT_INDEX_FILE: indexPath,
          GIT_ATTR_SOURCE: emptyTree,
        },
        encoding: 'utf8',
        timeout: GIT_STATUS_TIMEOUT_MS,
        maxBuffer: GIT_STATUS_MAX_BYTES,
        killSignal: 'SIGKILL',
      },
    );
    if (result.status !== 0) {
      return null;
    }

    return parsePorcelainCount(result.stdout);
  } catch {
    return null;
  } finally {
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Verifies that `<gitDir>/index` is either absent or a regular file (never a symlink or device).
 */
function isSafeIndexPath(indexPath: string): boolean {
  try {
    const info = lstatSync(indexPath, { throwIfNoEntry: false });
    return info === undefined || info.isFile();
  } catch {
    return false;
  }
}

/**
 * Populates a minimal isolated Git metadata directory with safe config, HEAD, and attributes.
 */
function prepareControlledGitDir(
  binary: string,
  controlledDir: string,
  repository: Repository,
): string {
  const controlledObjects = join(controlledDir, 'objects');
  const controlledRefs = join(controlledDir, 'refs');
  const controlledInfo = join(controlledDir, 'info');
  mkdirSync(controlledDir, { mode: TEMP_DIR_MODE });
  mkdirSync(controlledObjects, { mode: TEMP_DIR_MODE });
  mkdirSync(controlledRefs, { mode: TEMP_DIR_MODE });
  mkdirSync(controlledInfo, { mode: TEMP_DIR_MODE });
  writeFileSync(join(controlledDir, 'HEAD'), `${repository.base}\n`, { mode: TEMP_FILE_MODE });
  writeFileSync(join(controlledInfo, 'attributes'), DISABLED_ATTRIBUTES, { mode: TEMP_FILE_MODE });
  const safeFlags = readSafeCoreFlags(binary, repository);
  writeFileSync(join(controlledDir, 'config'), buildControlledConfig(repository, safeFlags), {
    mode: TEMP_FILE_MODE,
  });
  return controlledObjects;
}

/**
 * Writes the empty tree into the temporary isolated object store so `repository.objects` stays
 * untouched.
 */
function writeIsolatedEmptyTree(
  binary: string,
  controlledDir: string,
  controlledObjects: string,
): string | null {
  const result = spawnSync(
    binary,
    ['--no-pager', `--git-dir=${controlledDir}`, 'hash-object', '-t', 'tree', '-w', '--stdin'],
    {
      cwd: controlledDir,
      env: { ...BASE_GIT_ENV, GIT_OBJECT_DIRECTORY: controlledObjects },
      input: '',
      encoding: 'utf8',
      timeout: GIT_STATUS_TIMEOUT_MS,
      maxBuffer: GIT_STATUS_MAX_BYTES,
      killSignal: 'SIGKILL',
    },
  );
  if (result.status !== 0) {
    return null;
  }

  const hash = result.stdout.trim();
  return OBJECT_ID_PATTERN.test(hash) ? hash : null;
}

/**
 * Reads only strictly allowlisted non-executable `core.*` stat flags from a small regular repo
 * config file without following includes.
 */
function readSafeCoreFlags(binary: string, repository: Repository): Map<string, string> {
  const flags = new Map<string, string>();
  const configPath = safeRepoConfigPath(repository);
  if (configPath === undefined) {
    return flags;
  }

  const result = spawnSync(
    binary,
    ['--no-pager', 'config', '--no-includes', '--file', configPath, '--list', '-z'],
    {
      cwd: repository.root,
      env: BASE_GIT_ENV,
      encoding: 'utf8',
      timeout: GIT_STATUS_TIMEOUT_MS,
      maxBuffer: GIT_STATUS_MAX_BYTES,
      killSignal: 'SIGKILL',
    },
  );
  if (result.status !== 0) {
    return flags;
  }

  for (const record of result.stdout.split('\0')) {
    const separator = record.indexOf('\n');
    if (separator <= 0) {
      continue;
    }

    const key = record.slice(0, separator).toLowerCase();
    const value = record.slice(separator + 1).toLowerCase();
    if (isAllowedCoreFlag(key, value)) {
      flags.set(key, value);
    }
  }

  return flags;
}

/**
 * Returns the repository config file path if it is a small regular file, otherwise undefined.
 */
function safeRepoConfigPath(repository: Repository): string | undefined {
  const candidates =
    repository.commonDir === repository.gitDir
      ? [join(repository.gitDir, 'config')]
      : [join(repository.gitDir, 'config'), join(repository.commonDir, 'config')];
  for (const candidate of candidates) {
    try {
      const info = lstatSync(candidate, { throwIfNoEntry: false });
      if (info?.isFile() && info.size <= MAX_REPO_CONFIG_BYTES) {
        return candidate;
      }
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Validates that a config key and value pair is in the strict stat-flag allowlist.
 */
function isAllowedCoreFlag(key: string, value: string): boolean {
  if (!SAFE_CORE_FLAGS.has(key)) {
    return false;
  }

  return key === 'core.autocrlf' ? AUTOCRLF_FLAG_VALUES.has(value) : BOOLEAN_FLAG_VALUES.has(value);
}

/**
 * Builds the minimal isolated Git config content for the probe directory.
 */
function buildControlledConfig(
  repository: Repository,
  safeFlags: ReadonlyMap<string, string>,
): string {
  const version = repository.format === 'sha256' ? '1' : '0';
  const lines = ['[core]', `\trepositoryformatversion = ${version}`, '\tbare = false'];
  for (const [key, value] of safeFlags) {
    lines.push(`\t${key.slice('core.'.length)} = ${value}`);
  }

  if (repository.format === 'sha256') {
    lines.push('[extensions]', '\tobjectformat = sha256');
  }

  return `${lines.join('\n')}\n`;
}
