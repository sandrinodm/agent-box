import type { BoxContext, GitBoxContext } from '../boxes/host.ts';
import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { Argument, CommandContext } from './command.ts';
import type { Flag, ParsedArgs } from './flags.ts';

import { assertExpectedWorkspace } from '../boxes/expected-workspace.ts';
import { repoContext, resolveWorkspace } from '../boxes/host.ts';
import { validateBoxName } from '../boxes/names.ts';
import { noManagedBoxes, resolveBoxName } from '../boxes/selection.ts';
import { noSuchBox, readBox, withBoxLock } from '../boxes/state.ts';
import { CliError } from '../output/cli-error.ts';
import { findLinkTarget } from '../workspaces/link.ts';
import { NO_GIT_FLAG } from './command.ts';
import { flag, unexpectedArgument } from './flags.ts';
import { UsageError } from './usage-error.ts';

/**
 * The all-workspaces scope shared by ls and stop.
 */
export const ALL_BOXES = '--all';

/**
 * Targets a registered workspace directly by id, short id, name, or path instead of the current
 * directory.
 */
export const WORKSPACE_FLAG = '--workspace';

/**
 * Mutually exclusive target scope parsed for management commands (`ls`, `stop`).
 */
type BoxScope = {
  /**
   * Validated box name when targeting one box, or undefined when omitted or when `all` is true.
   */
  name: string | undefined;

  /**
   * Whether `--all` was supplied to operate across every registered workspace.
   */
  all: boolean;
};

/**
 * Minimal command context slice needed to open the host and resolve the active workspace.
 */
type SelectionContext = Pick<CommandContext, 'openHost' | 'scratch' | 'boxConstraint'>;

/**
 * The box a command addresses. An undefined name selects the workspace's only box. `cwd` overrides
 * the directory whose workspace is searched; `workspace` selects a registered workspace directly by
 * id, short id, name, or path without reading a host folder marker.
 */
export type BoxTarget = {
  /**
   * Requested box name, or undefined to resolve the single box in the workspace.
   */
  name: string | undefined;

  /**
   * Optional working directory override used instead of `process.cwd()` when resolving the
   * workspace.
   */
  cwd?: string | undefined;

  /**
   * Optional registered workspace target (id, short id, name, or recorded path).
   */
  workspace?: string | undefined;
};

/**
 * A box addressed by a command that only works in a Git checkout.
 */
export type GitBoxTarget = BoxTarget & {
  verb: 'diff' | 'land';
};

/**
 * Documents the optional box name of a command.
 */
export const BOX_ARGUMENT: Argument = {
  /**
   * Positional placeholder shown in usage and help text.
   */
  name: 'box',

  /**
   * Explains single-box auto-selection and error codes when zero or multiple boxes exist.
   */
  description:
    'Box name. Without one, uses the only box in the current workspace. Fails with ' +
    'ambiguous-box and lists the names when there are several, and with no-box when there is ' +
    'none. Never creates a box.',

  /**
   * Box name may be omitted when the workspace contains exactly one box.
   */
  optional: true,
};

/**
 * Builds the --all option of a management command.
 */
export const allBoxesFlag = (description: string): Flag =>
  flag(ALL_BOXES, description, { short: '-a' });

/**
 * Builds the --workspace option of a box management command.
 */
export const workspaceFlag = (description: string): Flag =>
  flag(WORKSPACE_FLAG, description, { value: 'WORKSPACE' });

/**
 * Reads an optional --workspace target and rejects combining it with --no-git.
 */
export const parseWorkspaceOption = (args: ParsedArgs, scratch = false): string | undefined => {
  const workspace = args.value(WORKSPACE_FLAG);
  if (workspace !== undefined && scratch) {
    throw new UsageError(`Choose ${NO_GIT_FLAG} or ${WORKSPACE_FLAG}.`);
  }

  return workspace;
};

/**
 * Validates a box or session name typed by the user, naming which one was rejected.
 */
export const parseName = (value: string, kind: 'box' | 'session'): string => {
  try {
    return validateBoxName(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    throw new UsageError(`Invalid ${kind} name ${JSON.stringify(value)}. ${reason}`);
  }
};

/**
 * Reads at most one positional box name. Throws a usage error for any further argument.
 */
export const parseBoxName = (command: string, args: ParsedArgs): string | undefined => {
  const [name, extra] = args.positionals;
  if (extra !== undefined) {
    throw unexpectedArgument(command, extra);
  }

  return name === undefined ? undefined : parseName(name, 'box');
};

/**
 * Validates that a management command targets either a named box or all boxes.
 */
export const parseBoxScope = (command: string, args: ParsedArgs, scratch = false): BoxScope => {
  const name = parseBoxName(command, args);
  const all = args.has(ALL_BOXES);
  if (all && scratch) {
    throw new UsageError(`Choose ${NO_GIT_FLAG} or ${ALL_BOXES}.`);
  }

  if (all && args.has(WORKSPACE_FLAG)) {
    throw new UsageError(`Choose ${ALL_BOXES} or ${WORKSPACE_FLAG}.`);
  }

  if (all && name !== undefined) {
    throw new UsageError(`Choose a box name or ${ALL_BOXES}.`);
  }

  return { name, all };
};

/**
 * Resolves an existing box in the current or explicitly named workspace and runs a command under
 * its lock. Throws if the workspace has no boxes or no box has the requested name.
 */
export const withSelectedBox = <Result>(
  context: SelectionContext,
  target: BoxTarget,
  action: (context: BoxContext, name: string) => Result,
): Result => {
  // An existing box implies an existing home, so a missing one is never created here.
  const host = context.openHost({ create: false });
  if (target.workspace !== undefined) {
    const resolved = findLinkTarget(host.home, target.workspace);
    const { id, kind, path } = resolved.record;
    const ctx: BoxContext = {
      ...host,
      repo: null,
      workspaceId: id,
      kind,
      directory: kind === 'scratch' ? path : undefined,
    };
    return withWorkspaceBox(ctx, target.name, action);
  }

  const workspace = resolveWorkspace({ scratch: context.scratch, cwd: target.cwd });
  const ctx = repoContext(host, { create: false, workspace });
  return withWorkspaceBox(ctx ?? workspace.kind, target.name, action);
};

/**
 * Resolves an existing box of the current Git checkout and runs a command under its lock. Rejects a
 * scratch workspace before opening the VM backend.
 */
export const withSelectedGitBox = <Result>(
  context: SelectionContext,
  target: GitBoxTarget,
  action: (context: GitBoxContext, name: string) => Result,
): Result => {
  const workspace = resolveWorkspace({ scratch: context.scratch, cwd: target.cwd });
  const { repo } = workspace;
  if (repo === null) {
    throw scratchReviewError(target.verb, context.scratch === true);
  }

  const expected =
    context.boxConstraint?.kind === 'git-action' ? context.boxConstraint.target : undefined;
  if (expected !== undefined) {
    assertExpectedWorkspace(workspace, expected);
  }

  const boxes = repoContext(context.openHost({ create: false }), { create: false, workspace });
  return withWorkspaceBox(boxes ?? workspace.kind, target.name, (ctx, name) => {
    if (expected === undefined) {
      return action({ ...ctx, repo }, name);
    }

    const current = resolveWorkspace({ scratch: context.scratch, cwd: target.cwd, home: ctx.home });
    const markerId = assertExpectedWorkspace(current, expected);
    if (markerId !== ctx.workspaceId || current.repo === null) {
      throw new CliError(
        'review-stale',
        'The workspace changed. Refresh the TUI before continuing.',
      );
    }

    return action({ ...ctx, repo: current.repo }, name);
  });
};

/**
 * Runs an action on a box of an opened workspace. A workspace without a marker or registry entry is
 * passed as its kind and has no boxes.
 */
const withWorkspaceBox = <Result>(
  context: BoxContext | WorkspaceKind,
  requestedName: string | undefined,
  action: (context: BoxContext, name: string) => Result,
): Result => {
  if (typeof context === 'string') {
    throw requestedName === undefined ? noManagedBoxes(context) : noSuchBox(context);
  }

  const name = resolveBoxName(context, requestedName, { create: false });
  // Rejecting an unknown name before locking keeps the lock file from being created for it. The
  // action reads the box again under the lock.
  if (!readBox(context.home, context.workspaceId, name)) {
    throw noSuchBox(context.kind);
  }

  return withBoxLock(context.lock, context.home, { workspaceId: context.workspaceId, name }, () =>
    action(context, name),
  );
};

/**
 * Explains that review and landing need Git, without blaming --no-git when the user did not pass
 * it.
 */
const scratchReviewError = (verb: string, forced: boolean): Error => {
  if (forced) {
    return new CliError(
      'not-git',
      `abx ${verb} needs a Git box, and ${NO_GIT_FLAG} selects scratch boxes. ` +
        `Run it without ${NO_GIT_FLAG} from the Git checkout that owns the box.`,
    );
  }

  return new CliError(
    'not-git',
    `abx ${verb} needs a Git checkout, and this directory is not inside one. ` +
      'Scratch boxes have no Git history to review or land.',
  );
};
