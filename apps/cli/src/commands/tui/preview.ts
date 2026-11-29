import type { TuiModal, TuiSessionEntry, TuiState } from './model.types.ts';
import type { TuiBox, TuiWorkspaceRow } from './tui.types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import {
  attachBoxArgs,
  attachSessionArgs,
  authRefreshArgs,
  authSetArgs,
  buildImageArgs,
  currentWorkspacePrefix,
  formatCommand,
  invalidBoxNameError,
  removeBoxArgs,
  resolveWorkspaceTarget,
  SESSION_PROGRAMS,
  workspaceLinkArgs,
  workspaceNewArgs,
  workspaceTargetPrefix,
} from './actions.ts';
import { landingBoxArgs } from './landing-actions.ts';

/**
 * Builds the `abx` argv for creating a new box from the New Box modal.
 */
export function newBoxArgs(modal: Extract<TuiModal, { kind: 'new-box' }>): Array<string> {
  const agent = AGENT_NAMES[modal.agentIndex] ?? 'claude';
  const name = modal.name.trim();
  const nameArgs = name.length > 0 ? [name] : [];
  const netArgs = modal.network === 'off' ? ['--net', 'off'] : [];
  return [...workspaceTargetPrefix(modal.target), agent, ...nameArgs, ...netArgs];
}

/**
 * Computes the live `$ abx ...` preview line shown at the bottom of the TUI.
 */
export function previewCommand(
  state: TuiState,
  repoBoxes: ReadonlyArray<TuiBox>,
  sessions: ReadonlyArray<TuiSessionEntry>,
): string {
  if (state.modal !== null) {
    return modalPreviewCommand(state, state.modal);
  }

  if (state.section === 'repo' || state.section === 'all') {
    return boxPreviewCommand(state, state.section === 'repo' ? repoBoxes : state.snapshot.boxes);
  }

  if (state.section === 'sessions') {
    return sessionPreviewCommand(state, sessions);
  }

  if (state.section === 'auth') {
    return authPreviewCommand(state);
  }

  return systemPreviewCommand(state);
}

/**
 * Computes the CLI preview for the Repo or All Boxes section.
 */
function boxPreviewCommand(state: TuiState, boxes: ReadonlyArray<TuiBox>): string {
  const box = boxes[state.selected[state.section]];
  if (box === undefined) {
    if (!state.snapshot.image?.present) {
      return formatCommand(buildImageArgs(false));
    }

    return state.snapshot.repo !== null
      ? formatCommand([...currentWorkspacePrefix(state), 'claude'])
      : 'abx ls --all';
  }

  if (box.status === 'missing-state' || invalidBoxNameError(box.name) !== null) {
    return 'abx ls --all';
  }

  const resolved = resolveWorkspaceTarget(state, box);
  if (!resolved.ok) {
    return 'abx ls --all';
  }

  if (box.status === 'error') {
    return box.id === undefined
      ? 'abx ls --all'
      : formatCommand(removeBoxArgs(resolved.prefix, box, true));
  }

  return formatCommand(attachBoxArgs(resolved.prefix, box));
}

/**
 * Computes the CLI preview for the Sessions section.
 */
function sessionPreviewCommand(state: TuiState, sessions: ReadonlyArray<TuiSessionEntry>): string {
  const entry = sessions[state.selected.sessions];
  if (
    entry === undefined ||
    entry.box.status !== 'ready' ||
    invalidBoxNameError(entry.box.name) !== null ||
    invalidBoxNameError(entry.session.name) !== null
  ) {
    return 'abx ls --all --sessions';
  }

  const resolved = resolveWorkspaceTarget(state, entry.box);
  if (!resolved.ok) {
    return 'abx ls --all --sessions';
  }

  return formatCommand(
    attachSessionArgs(resolved.prefix, entry.box, entry.session.program, entry.session.name),
  );
}

/**
 * Computes the CLI preview for the Auth section.
 */
function authPreviewCommand(state: TuiState): string {
  if (state.authSubTab === 'agents') {
    const subject = state.snapshot.auth[state.selected.auth];
    return subject === undefined ? 'abx auth status' : formatCommand(authSetArgs(subject));
  }

  const renewal = state.snapshot.renewals[state.selectedRenewals];
  if (
    renewal === undefined ||
    renewal.error !== null ||
    invalidBoxNameError(renewal.box) !== null
  ) {
    return 'abx auth status';
  }

  const resolved = resolveWorkspaceTarget(state, renewal);
  if (!resolved.ok) {
    return 'abx auth status';
  }

  return formatCommand(authRefreshArgs(resolved.prefix, renewal));
}

/**
 * Computes the CLI preview for an open modal overlay.
 */
function modalPreviewCommand(state: TuiState, modal: TuiModal): string {
  if (modal.kind === 'new-box') {
    return formatCommand(newBoxArgs(modal));
  }

  if (modal.kind === 'landing-mode') {
    const prefix = workspaceTargetPrefix(modal.target);
    return formatCommand(landingBoxArgs(prefix, modal.box, modal.verb, modal.modeIndex));
  }

  if (modal.kind === 'remove') {
    return formatCommand(
      removeBoxArgs(workspaceTargetPrefix(modal.target), modal.box, modal.force),
    );
  }

  const resolved = resolveWorkspaceTarget(state, modal.box);
  if (!resolved.ok) {
    return 'abx ls --all --sessions';
  }

  const program = SESSION_PROGRAMS[modal.programIndex] ?? 'shell';
  const sessionName = modal.name.trim() || program;
  return formatCommand(attachSessionArgs(resolved.prefix, modal.box, program, sessionName));
}

/**
 * Computes the CLI preview for the System section.
 */
function systemPreviewCommand(state: TuiState): string {
  if (state.systemSubTab === 'image') {
    return formatCommand(buildImageArgs(false));
  }

  if (state.systemSubTab === 'workspaces') {
    if (state.snapshot.repo === null) {
      return 'abx workspace ls';
    }

    const workspace: TuiWorkspaceRow | undefined =
      state.snapshot.workspaces[state.selectedWorkspaces];
    if (workspace?.id) {
      return formatCommand(workspaceLinkArgs(state, workspace.id));
    }

    if (state.snapshot.workspaces.length === 0) {
      return formatCommand(workspaceNewArgs(state));
    }

    return 'abx workspace ls';
  }

  return 'abx status';
}
