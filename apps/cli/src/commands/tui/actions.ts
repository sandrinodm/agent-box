import type { ExpectedTarget, TuiOutcome, TuiState } from './model.types.ts';
import type {
  TuiAuthMode,
  TuiAuthSubject,
  TuiBox,
  TuiBoxRenewal,
  TuiRepoInfo,
} from './tui.types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { shellWord } from '../../boxes/command-hint.ts';
import { BRANCH_REF_PREFIX, validateBoxName } from '../../boxes/names.ts';
import { DIRECTORY_FLAG, NO_GIT_FLAG } from '../command.ts';

/**
 * Box statuses permitted for operations that require a healthy host state record.
 */
export const READY_STATUSES: ReadonlySet<TuiBox['status']> = new Set(['ready']);

/**
 * Box statuses permitted for interactive attach (including incomplete boxes for recovery).
 */
const ATTACH_STATUSES: ReadonlySet<TuiBox['status']> = new Set(['ready', 'incomplete']);

/**
 * Box statuses permitted for box removal (including broken boxes removable with `--force`).
 */
export const REMOVE_STATUSES: ReadonlySet<TuiBox['status']> = new Set([
  'ready',
  'incomplete',
  'error',
]);

/**
 * Programs available when creating a second named session inside a running box.
 */
export const SESSION_PROGRAMS: ReadonlyArray<string> = ['shell', ...AGENT_NAMES];

/**
 * Minimal workspace identity fields shared by `TuiBox` and `TuiBoxRenewal`.
 */
type WorkspaceTargetRef = Pick<
  TuiBox,
  'workspaceId' | 'workspaceName' | 'workspacePath' | 'workspaceKind' | 'inCurrentWorkspace'
>;

/**
 * Resolved workspace prefix flags and expected target metadata, or a refusal reason.
 */
export type ResolvedWorkspaceTarget =
  | {
      /**
       * Resolution succeeded.
       */
      readonly ok: true;

      /**
       * Global `-C` and `--no-git` flags to prepend to the CLI argv.
       */
      readonly prefix: Array<string>;

      /**
       * Expected workspace identity verified immediately before dispatch.
       */
      readonly target: ExpectedTarget;
    }
  | {
      /**
       * Resolution failed because the target workspace is missing path or kind metadata.
       */
      readonly ok: false;

      /**
       * Error message shown in the footer notice.
       */
      readonly error: string;
    };

/**
 * Builds the `abx ...` shell string for display in previews and notices.
 */
export function formatCommand(args: ReadonlyArray<string>): string {
  return ['abx', ...args.map(shellWord)].join(' ');
}

/**
 * Helper that constructs a suspend-and-run CLI outcome.
 */
export function runOutcome(
  args: Array<string>,
  pauseAfter: boolean,
  summary: string,
  expectedTarget?: ExpectedTarget,
): Extract<TuiOutcome, { kind: 'run' }> {
  const base: Extract<TuiOutcome, { kind: 'run' }> = {
    kind: 'run',
    args,
    command: formatCommand(args),
    pauseAfter,
    summary,
  };
  return expectedTarget === undefined ? base : { ...base, expectedTarget };
}

/**
 * Returns a validation error message if `name` is not a legal box/session name, or null if valid.
 */
export function invalidBoxNameError(name: string): string | null {
  try {
    validateBoxName(name);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Invalid box name.';
    return `Invalid box name ${JSON.stringify(name)}: ${reason}`;
  }
}

/**
 * Resolves canonical `-C` / `--no-git` flags and `ExpectedTarget` for a box or renewal row,
 * refusing foreign targets that lack a recorded folder path or workspace kind.
 */
export function resolveWorkspaceTarget(
  state: TuiState,
  ref: WorkspaceTargetRef,
): ResolvedWorkspaceTarget {
  const activeRepo = ref.inCurrentWorkspace ? state.snapshot.repo : null;
  if (activeRepo !== null && activeRepo.workspaceId !== ref.workspaceId) {
    return {
      ok: false,
      error: 'The current workspace changed. Refresh the TUI before continuing.',
    };
  }

  if (activeRepo !== null) {
    const target = currentWorkspaceTarget(activeRepo);
    return { ok: true, prefix: workspaceTargetPrefix(target), target };
  }

  const workspacePath = ref.workspacePath;
  if (workspacePath === undefined) {
    const error = ref.inCurrentWorkspace
      ? `Cannot resolve workspace path for ${ref.workspaceName}.`
      : `Workspace ${ref.workspaceName} has no recorded folder path; relink it with abx workspace link before acting.`;
    return { ok: false, error };
  }

  const workspaceKind = ref.workspaceKind;
  if (workspaceKind === undefined) {
    return {
      ok: false,
      error: `Workspace ${ref.workspaceName} has an unknown workspace kind; inspect it with abx workspace ls.`,
    };
  }

  const target: ExpectedTarget = {
    workspaceId: ref.workspaceId,
    workspaceKind,
    workspacePath,
    checkoutPath: workspacePath,
  };
  return { ok: true, prefix: workspaceTargetPrefix(target), target };
}

/**
 * Global flags for commands acting on the currently opened folder.
 */
export function currentWorkspacePrefix(state: TuiState): Array<string> {
  const { repo, directory } = state.snapshot;
  if (repo !== null) {
    return workspaceTargetPrefix(currentWorkspaceTarget(repo));
  }

  return directory === undefined ? [] : [DIRECTORY_FLAG, directory];
}

/**
 * Uses the target's checkout root, opting out of Git for a scratch folder.
 */
export function workspaceTargetPrefix(target: ExpectedTarget): Array<string> {
  const prefix = [DIRECTORY_FLAG, target.checkoutPath];
  if (target.workspaceKind === 'scratch') {
    prefix.push(NO_GIT_FLAG);
  }

  return prefix;
}

/**
 * Builds an `ExpectedTarget` anchored to the current workspace folder.
 */
export function currentWorkspaceTarget(repo: TuiRepoInfo): ExpectedTarget {
  const base: ExpectedTarget = {
    workspaceId: repo.workspaceId,
    workspaceKind: repo.kind,
    workspacePath: repo.workspacePath,
    checkoutPath: repo.checkoutPath,
  };
  if (repo.kind === 'scratch') {
    return base;
  }

  const checkoutRef = repo.branch === null ? null : BRANCH_REF_PREFIX + repo.branch;
  return { ...base, checkoutRef };
}

/**
 * Pure argv builder for attaching to an existing box with `--no-create`.
 */
export function attachBoxArgs(
  prefix: ReadonlyArray<string>,
  box: TuiBox,
  program?: string,
): Array<string> {
  return [...prefix, program ?? box.agents[0] ?? 'shell', box.name, '--no-create'];
}

/**
 * Pure argv builder for attaching to a named session inside an existing box with `--no-create`.
 */
export function attachSessionArgs(
  prefix: ReadonlyArray<string>,
  box: TuiBox,
  program: string,
  sessionName: string,
): Array<string> {
  const verb = program === 'root-shell' ? 'shell' : program;
  const rootFlag = program === 'root-shell' ? ['--root'] : [];
  const sessionArgs = sessionName === program ? [] : ['-s', sessionName];
  return [...prefix, verb, box.name, '--no-create', ...rootFlag, ...sessionArgs];
}

/**
 * Pure argv builder for stopping one box.
 */
export function stopBoxArgs(prefix: ReadonlyArray<string>, box: TuiBox): Array<string> {
  return [...prefix, 'stop', box.name];
}

/**
 * Pure argv builder for removing one box.
 */
export function removeBoxArgs(
  prefix: ReadonlyArray<string>,
  box: TuiBox,
  force: boolean,
): Array<string> {
  return force ? [...prefix, 'rm', box.name, '--force'] : [...prefix, 'rm', box.name];
}

/**
 * Pure argv builder for configuring an authentication subject (or showing GitHub auth help).
 */
export function authSetArgs(subject: TuiAuthSubject): Array<string> {
  return subject.id === 'github' ? ['help', 'auth', 'github'] : ['auth', 'set', subject.id];
}

/**
 * Pure argv builder for host-managed `abx auth login`, carrying `--profile` when configured.
 */
export function authLoginArgs(subject: TuiAuthSubject): Array<string> | null {
  const hostMode = selectHostLoginMode(subject);
  if (hostMode === undefined) {
    return null;
  }

  const args = [
    'auth',
    'login',
    subject.id,
    '--provider',
    hostMode.provider,
    '--mode',
    hostMode.mode,
  ];
  if (subject.configured?.profile) {
    args.push('--profile', subject.configured.profile);
  }

  return args;
}

/**
 * Pure argv builder for verifying an agent credential on the active image.
 */
export function authVerifyArgs(subject: TuiAuthSubject): Array<string> | null {
  return subject.id === 'github' ? null : ['auth', 'verify', subject.id];
}

/**
 * Pure argv builder for refreshing credentials bound to a running box.
 */
export function authRefreshArgs(
  prefix: ReadonlyArray<string>,
  renewal: TuiBoxRenewal,
): Array<string> {
  return [...prefix, 'auth', 'refresh', renewal.box];
}

/**
 * Pure argv builder for revoking credentials bound to a running box.
 */
export function authRevokeArgs(
  prefix: ReadonlyArray<string>,
  renewal: TuiBoxRenewal,
): Array<string> {
  return [...prefix, 'auth', 'revoke', renewal.box];
}

/**
 * Pure argv builder for building or rebuilding the base image.
 */
export function buildImageArgs(rebuild: boolean): Array<string> {
  return rebuild ? ['image', 'build', '--rebuild'] : ['image', 'build'];
}

/**
 * Pure argv builder for linking the current folder to an existing workspace id.
 */
export function workspaceLinkArgs(state: TuiState, workspaceId: string): Array<string> {
  return [...currentWorkspacePrefix(state), 'workspace', 'link', workspaceId];
}

/**
 * Pure argv builder for creating a new workspace for the current folder.
 */
export function workspaceNewArgs(state: TuiState): Array<string> {
  return [...currentWorkspacePrefix(state), 'workspace', 'new'];
}

/**
 * Validates box status, name, and workspace target, setting a footer notice on refusal.
 */
export function requireActionableBox(
  state: TuiState,
  box: TuiBox,
  allowedStatuses: ReadonlySet<TuiBox['status']>,
): Extract<ResolvedWorkspaceTarget, { ok: true }> | null {
  if (box.status === 'missing-state') {
    state.notice = {
      kind: 'error',
      message: `Orphan machine ${box.machine ?? box.name} has no host state; inspect or delete it with smolvm.`,
    };
    return null;
  }

  if (!allowedStatuses.has(box.status)) {
    state.notice = {
      kind: box.status === 'error' ? 'error' : 'info',
      message: box.message ?? `Box ${box.name} is not ready (${box.status}).`,
    };
    return null;
  }

  const nameError = invalidBoxNameError(box.name);
  if (nameError !== null) {
    state.notice = { kind: 'error', message: nameError };
    return null;
  }

  const resolved = resolveWorkspaceTarget(state, box);
  if (!resolved.ok) {
    state.notice = { kind: 'error', message: resolved.error };
    return null;
  }

  return resolved;
}

/**
 * Builds an interactive attach outcome for a box's default agent or explicit program.
 */
export function attachBoxOutcome(state: TuiState, box: TuiBox, program?: string): TuiOutcome {
  const resolved = requireActionableBox(state, box, ATTACH_STATUSES);
  if (resolved === null) {
    return 'redraw';
  }

  const args = attachBoxArgs(resolved.prefix, box, program);
  return { kind: 'attach', args, command: formatCommand(args), expectedTarget: resolved.target };
}

/**
 * Builds an interactive attach outcome for a specific named session inside a box.
 */
export function attachSessionOutcome(
  state: TuiState,
  box: TuiBox,
  program: string,
  sessionName: string,
): TuiOutcome {
  const resolved = requireActionableBox(state, box, READY_STATUSES);
  if (resolved === null) {
    return 'redraw';
  }

  const sessionError = invalidBoxNameError(sessionName);
  if (sessionError !== null) {
    state.notice = { kind: 'error', message: sessionError };
    return 'redraw';
  }

  const args = attachSessionArgs(resolved.prefix, box, program, sessionName);
  return { kind: 'attach', args, command: formatCommand(args), expectedTarget: resolved.target };
}

/**
 * Builds a stop outcome for one ready box.
 */
export function stopBoxOutcome(state: TuiState, box: TuiBox): TuiOutcome {
  const resolved = requireActionableBox(state, box, READY_STATUSES);
  if (resolved === null) {
    return 'redraw';
  }

  return runOutcome(
    stopBoxArgs(resolved.prefix, box),
    false,
    `Stop box ${box.name}`,
    resolved.target,
  );
}

/**
 * Opens the Remove Box confirmation modal for a non-orphan box.
 */
export function openRemoveModal(state: TuiState, box: TuiBox): TuiOutcome {
  const resolved = requireActionableBox(state, box, REMOVE_STATUSES);
  if (resolved === null) {
    return 'redraw';
  }

  if (box.id === undefined) {
    state.notice = { kind: 'error', message: `Cannot verify the identity of box ${box.name}.` };
    return 'redraw';
  }

  state.modal = {
    kind: 'remove',
    box,
    target: resolved.target,
    boxId: box.id,
    force: box.status === 'error',
  };
  state.notice = null;
  return 'redraw';
}

/**
 * Builds an `abx auth set` outcome, or `abx help auth github` for GitHub.
 */
export function authSetOutcome(subject: TuiAuthSubject): TuiOutcome {
  const summary =
    subject.id === 'github'
      ? 'Show GitHub authentication help'
      : `Configure authentication for ${subject.label}`;
  return runOutcome(authSetArgs(subject), true, summary);
}

/**
 * Builds an `abx auth login` outcome when the subject supports a host-managed login mode.
 */
export function authLoginOutcome(state: TuiState, subject: TuiAuthSubject): TuiOutcome {
  const args = authLoginArgs(subject);
  if (args === null) {
    state.notice = {
      kind: 'info',
      message: `${subject.label} does not use a host-managed login; press c for auth set.`,
    };
    return 'redraw';
  }

  return runOutcome(args, true, `Sign in to ${subject.label}`);
}

/**
 * Builds an `abx auth verify` outcome for one agent.
 */
export function authVerifyOutcome(state: TuiState, subject: TuiAuthSubject): TuiOutcome {
  const args = authVerifyArgs(subject);
  if (args === null) {
    state.notice = { kind: 'info', message: 'GitHub credential verification is not enabled.' };
    return 'redraw';
  }

  return runOutcome(args, true, `Verify ${subject.label} on active image`);
}

/**
 * Builds an `abx image build` outcome.
 */
export function buildImageOutcome(rebuild: boolean): TuiOutcome {
  return runOutcome(
    buildImageArgs(rebuild),
    true,
    rebuild ? 'Rebuild base image' : 'Build base image',
  );
}

/**
 * Picks the configured host-login mode when present, otherwise the first supported host-login mode.
 */
function selectHostLoginMode(subject: TuiAuthSubject): TuiAuthMode | undefined {
  const configured = subject.configured;
  if (configured !== null) {
    const matched = subject.modes.find(
      (mode) =>
        mode.kind === 'host-login' &&
        mode.provider === configured.provider &&
        mode.mode === configured.mode,
    );
    if (matched !== undefined) {
      return matched;
    }
  }

  return subject.modes.find((mode) => mode.kind === 'host-login');
}
