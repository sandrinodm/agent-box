import type { Repository } from '@agent-box/git';
import type { HostTarget } from '@agent-box/host-platform';
import type { BackendProbe, Smolvm } from '@agent-box/smolvm';

import { findRepository } from '@agent-box/git';
import { escapeOutput } from '@agent-box/smolvm';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

import type { Lock } from '../lock.ts';
import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { ResolvedWorkspace, WorkspaceIdentity } from '../workspaces/registry.ts';
import type { ExpectedWorkspaceTarget } from './expected-workspace.ts';
import type { WorkspaceId } from './state.ts';

import { checkHome, getStateHome, openHome } from '../home.ts';
import { CliError } from '../output/cli-error.ts';
import { notice } from '../output/terminal.ts';
import {
  gitWorkspacePath,
  markerDirectory,
  readMarker,
  replaceMarkerAndPublish,
  writeMarker,
} from '../workspaces/marker.ts';
import { ensureWorkspace, refreshWorkspace } from '../workspaces/registry.ts';
import { assertExpectedMarker } from './expected-workspace.ts';

/**
 * The host state location, pinned VM backend and native lock primitives.
 */
export type Host = {
  /**
   * The target selected at command entry, used to enforce native login policy.
   */
  target?: HostTarget;

  /**
   * The abx home, already opened.
   */
  home: string;

  /**
   * The smolvm backend.
   */
  backend: Smolvm;

  /**
   * The native file locks.
   */
  lock: Lock;

  /**
   * Starts a detached background worker, such as the credential renewal worker.
   */
  spawnWorker?: (args: string, env: string) => number;
};

/**
 * Host workspace and backend settings shared by box operations. `directory` is the canonical
 * scratch directory, set only for a scratch workspace.
 */
export type BoxContext = Host & {
  repo: Repository | null;
  workspaceId: WorkspaceId;
  kind: WorkspaceKind;
  directory?: string | undefined;
};

/**
 * A box scope inside a Git checkout, as required by review and landing.
 */
export type GitBoxContext = BoxContext & {
  repo: Repository;
};

/**
 * Options for resolving the current Git or scratch workspace.
 */
export type WorkspaceOptions = {
  /**
   * Uses the folder as a scratch workspace even inside a Git checkout.
   */
  scratch?: boolean | undefined;

  /**
   * The folder to resolve. Defaults to the current directory.
   */
  cwd?: string | undefined;

  /**
   * The abx home no workspace may be inside. Defaults to the configured one.
   */
  home?: string | undefined;

  /**
   * The user's home directory, which is never a scratch workspace. Defaults to the real one.
   */
  userHome?: string | undefined;
};

/**
 * The resolved Git checkout or scratch directory of the current invocation. `path` is the folder
 * that holds the marker directory: the common Git directory's parent for Git, the canonical folder
 * for scratch.
 */
export type Workspace = { path: string; markerDirectory: string } & (
  | { kind: 'git'; repo: Repository }
  | { kind: 'scratch'; repo: null }
);

/**
 * How a box scope is opened.
 */
export type RepoContextOptions = {
  /**
   * Writes a missing marker and registers the workspace, which only box creation and launch may do.
   */
  create: boolean;

  /**
   * The workspace to open. Defaults to the one resolved from the current directory.
   */
  workspace?: Workspace;

  /**
   * Requires the confirmed marker to match under its lock when registering for TUI creation.
   */
  expectedWorkspace?: ExpectedWorkspaceTarget | undefined;

  /**
   * Prints the copy warning. Defaults to a host notice on stderr.
   */
  warn?: (message: string) => void;
};

/**
 * How a command opens the host. `create: false` checks the home without creating it or writing its
 * layout marker, for commands that only read state. Defaults to creating it.
 */
export type HostOptions = {
  /**
   * Whether a missing home is created with its layout marker. Defaults to true.
   */
  create?: boolean | undefined;

  /**
   * Re-probes and re-opens the backend instead of reusing a cached backend handle.
   */
  fresh?: boolean | undefined;

  /**
   * Pre-computed backend probe result to reuse when opening the backend.
   */
  probe?: BackendProbe | undefined;
};

/**
 * Returns the home a host opens: created with its layout marker by default, only checked with
 * `create: false`.
 */
export const hostHome = (options: HostOptions = {}): string =>
  options.create === false ? checkHome() : openHome();

/**
 * Finds a committed checkout or the canonical scratch directory, without reading or writing its
 * marker. Throws for invalid Git checkouts unless scratch is explicitly selected, for a scratch
 * folder that is the user's home or whose `.abx` would be the abx home, and for any workspace
 * inside the abx home.
 */
export const resolveWorkspace = (options: WorkspaceOptions = {}): Workspace => {
  const cwd = options.cwd ?? process.cwd();
  const repo = options.scratch ? null : findRepository(cwd);
  const workspace = workspaceAt(cwd, repo);
  checkWorkspaceRoot(workspace, {
    home: canonical(options.home ?? getStateHome()),
    userHome: canonical(options.userHome ?? homedir()),
  });
  return workspace;
};

/**
 * Opens the workspace's box scope. Reads the marker; with `create`, writes a missing one and
 * registers the workspace. Without it, returns undefined for a missing marker or an unregistered
 * id. Either way, refreshes the recorded name and path of a registered workspace, and warns instead
 * when the folder looks like a copy of the recorded one.
 */
export const repoContext = (host: Host, options: RepoContextOptions): BoxContext | undefined => {
  const workspace = options.workspace ?? resolveWorkspace();
  const expected = options.create ? options.expectedWorkspace : undefined;
  const resolved =
    expected === undefined
      ? registerWorkspace(host, workspace, options.create)
      : registerExpectedWorkspace(host, workspace, expected);
  if (!resolved) {
    return undefined;
  }

  if (resolved.copiedFrom !== undefined) {
    (options.warn ?? notice)(copyWarning(workspace.path, resolved.copiedFrom));
  }

  const { id } = resolved.record;
  if (workspace.kind === 'git') {
    return { ...host, repo: workspace.repo, workspaceId: id, kind: 'git' };
  }

  return { ...host, repo: null, workspaceId: id, kind: 'scratch', directory: workspace.path };
};

/**
 * Opens or registers the workspace for a new box. A previously reported copy warning is suppressed.
 * Throws when the workspace cannot be opened with the expected identity.
 */
export function createBoxWorkspace(
  host: Host,
  workspace: Workspace,
  options: { known: boolean; expectedWorkspace: ExpectedWorkspaceTarget | undefined },
): BoxContext {
  const { known, expectedWorkspace } = options;
  const ctx = repoContext(host, {
    create: true,
    workspace,
    expectedWorkspace,
    warn: known ? () => undefined : notice,
  });
  if (!ctx) {
    throw new Error('Could not initialize the workspace’s box identity.');
  }

  return ctx;
}

/**
 * Locates the marker of a Git repository or a scratch folder.
 */
const workspaceAt = (cwd: string, repo: Repository | null): Workspace => {
  if (repo === null) {
    const path = realpathSync(cwd);
    return { kind: 'scratch', repo: null, path, markerDirectory: markerDirectory('scratch', path) };
  }

  const path = gitWorkspacePath(repo.commonDir);
  return { kind: 'git', repo, path, markerDirectory: join(repo.commonDir, 'abx') };
};

/**
 * Applies the folder guards against canonical paths of the abx home and the user's home.
 */
const checkWorkspaceRoot = (
  workspace: Workspace,
  homes: { home: string; userHome: string },
): void => {
  const roots = workspace.repo
    ? [workspace.path, workspace.repo.root, workspace.repo.commonDir]
    : [workspace.path];
  const insideHome = roots.some((root) => isInside(root, homes.home));
  const scratchAtHome =
    workspace.kind === 'scratch' &&
    (workspace.path === homes.userHome || workspace.markerDirectory === homes.home);
  if (insideHome || scratchAtHome) {
    throw refusedWorkspace(workspace.repo?.root ?? workspace.path);
  }
};

/**
 * Reads the marker and resolves its id in the registry. The marker lock and the registry lock are
 * taken one after the other, never nested.
 */
const registerWorkspace = (
  host: Host,
  workspace: Workspace,
  create: boolean,
): ResolvedWorkspace | undefined => {
  const marked = readMarker(workspace.markerDirectory);
  if (marked === undefined && !create) {
    return undefined;
  }

  const id = marked ?? writeMarker(workspace.markerDirectory, randomUUID(), host.lock);
  const identity = folderIdentity(workspace, id);
  return create
    ? ensureWorkspace(host.home, host.lock, identity)
    : refreshWorkspace(host.home, host.lock, identity);
};

/**
 * Claims and registers the confirmed workspace without adopting a marker added after confirmation.
 */
function registerExpectedWorkspace(
  host: Host,
  workspace: Workspace,
  expected: ExpectedWorkspaceTarget,
): ResolvedWorkspace {
  const id = expected.workspaceId ?? randomUUID();
  return replaceMarkerAndPublish(workspace.markerDirectory, id, host.lock, {
    check: (markerId) => assertExpectedMarker(expected, markerId),
    publish: () => ensureWorkspace(host.home, host.lock, folderIdentity(workspace, id)),
  });
}

/**
 * Builds the registry identity shared by every checkout of a workspace.
 */
function folderIdentity(workspace: Workspace, id: string): WorkspaceIdentity {
  return { id, kind: workspace.kind, name: basename(workspace.path), path: workspace.path };
}

/**
 * Resolves a path through existing links. A missing path is only made absolute.
 */
const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * Reports whether a path is inside a directory or is the directory itself.
 */
const isInside = (path: string, directory: string): boolean => {
  const rest = relative(directory, path);
  return rest === '' || (rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest));
};

/**
 * The refusal for a folder abx must not treat as a workspace.
 */
const refusedWorkspace = (directory: string): Error =>
  new CliError(
    'workspace-refused',
    `abx does not use ${escapeOutput(directory)} as a workspace. ` +
      'cd into a project folder or pass -C DIR.',
  );

/**
 * Explains that a folder carries the marker of a workspace recorded for another folder.
 */
export const copyWarning = (current: string, recorded: string): string =>
  `${escapeOutput(current)} has the same workspace marker as ${escapeOutput(recorded)}, so it ` +
  `looks like a copy, and its boxes stay with ${escapeOutput(recorded)}. Run abx workspace new to ` +
  'give this folder its own workspace, or abx workspace link --force to move the workspace here.';
