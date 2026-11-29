import type { ResolvedWorkspaceTarget } from './actions.ts';
import type { TuiOutcome, TuiSessionEntry, TuiState } from './model.types.ts';
import type { TuiBox, TuiBoxRenewal, TuiSnapshot, TuiWorkspaceRow } from './tui.types.ts';

import {
  attachBoxOutcome,
  attachSessionOutcome,
  authLoginOutcome,
  authRefreshArgs,
  authRevokeArgs,
  authSetOutcome,
  authVerifyOutcome,
  buildImageOutcome,
  currentWorkspaceTarget,
  invalidBoxNameError,
  openRemoveModal,
  resolveWorkspaceTarget,
  runOutcome,
  stopBoxOutcome,
  workspaceLinkArgs,
  workspaceNewArgs,
} from './actions.ts';
import { diffBoxOutcome } from './landing-actions.ts';
import { openLandingModeModal, openNewBoxModal, openNewSessionModal } from './modals.ts';

/**
 * ASCII keys treated as Enter confirmation.
 */
const ENTER_KEYS = new Set<number>([10, 13]);

/**
 * Box action keys for shell, named session, diff, diff mode, land, stop and removal.
 */
const BOX_ACTION_KEYS = new Set<number>([0x73, 0x53, 0x64, 0x44, 0x6c, 0x78, 0x72]);

/**
 * Backend machine state indicating a live running VM.
 */
const RUNNING_STATE = 'running';

/**
 * Filters boxes belonging to the currently opened workspace.
 */
export function currentRepoBoxes(snapshot: TuiSnapshot): Array<TuiBox> {
  return snapshot.boxes.filter((box) => box.inCurrentWorkspace);
}

/**
 * Collects every session across running boxes for the machine-wide Sessions view.
 */
export function collectSessions(snapshot: TuiSnapshot): Array<TuiSessionEntry> {
  const entries: Array<TuiSessionEntry> = [];
  for (const box of snapshot.boxes) {
    if (box.status !== 'ready' || box.state !== RUNNING_STATE) {
      continue;
    }

    for (const session of box.sessions) {
      entries.push({ box, session });
    }
  }

  return entries;
}

/**
 * Dispatches section-specific action keys for the active top-level section.
 */
export function handleSectionAction(state: TuiState, key: number): TuiOutcome {
  if (state.section === 'repo' || state.section === 'all') {
    return handleBoxSectionKey(state, key);
  }

  if (state.section === 'sessions') {
    return handleSessionsKey(state, key);
  }

  if (state.section === 'auth') {
    return handleAuthKey(state, key);
  }

  return handleSystemKey(state, key);
}

/**
 * Blocks an item-targeted action once when the previous selection vanished after a refresh.
 */
function guardShiftedSelection(state: TuiState): boolean {
  if (!state.selectionShifted) {
    return false;
  }

  state.selectionShifted = false;
  state.notice = {
    kind: 'info',
    message:
      'Selection changed after refresh. Press the key again to confirm on the highlighted item.',
  };
  return true;
}

/**
 * Handles actions on the Repo and All Boxes sections.
 */
function handleBoxSectionKey(state: TuiState, key: number): TuiOutcome {
  const list = state.section === 'repo' ? currentRepoBoxes(state.snapshot) : state.snapshot.boxes;
  const box = list[state.selected[state.section]];
  if (key === 0x6e) {
    return openNewBoxModal(state);
  }

  if (ENTER_KEYS.has(key)) {
    if (box === undefined) {
      return state.snapshot.image?.present ? openNewBoxModal(state) : buildImageOutcome(false);
    }

    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return attachBoxOutcome(state, box);
  }

  if (box === undefined) {
    return 'unchanged';
  }

  return dispatchSelectedBoxKey(state, box, key);
}

/**
 * Dispatches item-targeted action keys on a selected box row.
 */
function dispatchSelectedBoxKey(state: TuiState, box: TuiBox, key: number): TuiOutcome {
  if (!BOX_ACTION_KEYS.has(key)) {
    return 'unchanged';
  }

  if (guardShiftedSelection(state)) {
    return 'redraw';
  }

  switch (key) {
    case 0x73:
      return attachBoxOutcome(state, box, 'shell');
    case 0x53:
      return openNewSessionModal(state, box);
    case 0x64:
      return diffBoxOutcome(state, box);
    case 0x44:
      return openLandingModeModal(state, box, 'diff');
    case 0x6c:
      return openLandingModeModal(state, box, 'land');
    case 0x78:
      return stopBoxOutcome(state, box);
    case 0x72:
      return openRemoveModal(state, box);
    default:
      return 'unchanged';
  }
}

/**
 * Handles actions in the machine-wide Sessions view.
 */
function handleSessionsKey(state: TuiState, key: number): TuiOutcome {
  const entries = collectSessions(state.snapshot);
  const entry = entries[state.selected.sessions];
  if (key === 0x6e) {
    const running =
      entry?.box ??
      state.snapshot.boxes.find((box) => box.status === 'ready' && box.state === RUNNING_STATE);
    if (running === undefined) {
      state.notice = { kind: 'info', message: 'Start a box first to open another session.' };
      return 'redraw';
    }

    return openNewSessionModal(state, running);
  }

  if (entry === undefined) {
    return 'unchanged';
  }

  if (ENTER_KEYS.has(key)) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return attachSessionOutcome(state, entry.box, entry.session.program, entry.session.name);
  }

  if (key === 0x78) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return stopBoxOutcome(state, entry.box);
  }

  return 'unchanged';
}

/**
 * Handles actions in the Auth section (Agents & Providers or Active Box Renewals).
 */
function handleAuthKey(state: TuiState, key: number): TuiOutcome {
  if (state.authSubTab === 'agents') {
    return handleAuthAgentsKey(state, key);
  }

  const renewal = state.snapshot.renewals[state.selectedRenewals];
  if (renewal === undefined) {
    return 'unchanged';
  }

  if (key === 0x66 || ENTER_KEYS.has(key)) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    const resolved = requireActionableRenewal(state, renewal);
    if (resolved === null) {
      return 'redraw';
    }

    return runOutcome(
      authRefreshArgs(resolved.prefix, renewal),
      true,
      `Refresh credentials for ${renewal.box}`,
      resolved.target,
    );
  }

  if (key === 0x78) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    const resolved = requireActionableRenewal(state, renewal);
    if (resolved === null) {
      return 'redraw';
    }

    return runOutcome(
      authRevokeArgs(resolved.prefix, renewal),
      true,
      `Revoke credentials for ${renewal.box}`,
      resolved.target,
    );
  }

  return 'unchanged';
}

/**
 * Handles actions on the Auth -> Agents & Providers sub-tab.
 */
function handleAuthAgentsKey(state: TuiState, key: number): TuiOutcome {
  const subject = state.snapshot.auth[state.selected.auth];
  if (subject === undefined) {
    return 'unchanged';
  }

  if (key === 0x63 || ENTER_KEYS.has(key)) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return authSetOutcome(subject);
  }

  if (key === 0x6f) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return authLoginOutcome(state, subject);
  }

  if (key === 0x76) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return authVerifyOutcome(state, subject);
  }

  return 'unchanged';
}

/**
 * Validates a renewal row's inspection status, box name, and workspace target.
 */
function requireActionableRenewal(
  state: TuiState,
  renewal: TuiBoxRenewal,
): Extract<ResolvedWorkspaceTarget, { ok: true }> | null {
  if (renewal.error !== null) {
    state.notice = {
      kind: 'error',
      message: `Renewal inspection failed for ${renewal.box}; refresh before acting.`,
    };
    return null;
  }

  const nameError = invalidBoxNameError(renewal.box);
  if (nameError !== null) {
    state.notice = { kind: 'error', message: nameError };
    return null;
  }

  const resolved = resolveWorkspaceTarget(state, renewal);
  if (!resolved.ok) {
    state.notice = { kind: 'error', message: resolved.error };
    return null;
  }

  return resolved;
}

/**
 * Handles actions in the System section (Image, Workspaces, Host).
 */
function handleSystemKey(state: TuiState, key: number): TuiOutcome {
  if (state.systemSubTab === 'image') {
    if (key === 0x62 || ENTER_KEYS.has(key)) {
      return buildImageOutcome(false);
    }

    if (key === 0x42) {
      return buildImageOutcome(true);
    }

    return 'unchanged';
  }

  if (state.systemSubTab !== 'workspaces') {
    return 'unchanged';
  }

  if (key === 0x6e) {
    return dispatchWorkspaceNew(state);
  }

  const workspace = state.snapshot.workspaces[state.selectedWorkspaces];
  if (workspace === undefined) {
    return 'unchanged';
  }

  if (key === 0x6c && workspace.id !== null) {
    if (guardShiftedSelection(state)) {
      return 'redraw';
    }

    return dispatchWorkspaceLink(state, workspace);
  }

  return 'unchanged';
}

/**
 * Dispatches `abx workspace new` anchored to the currently opened project folder.
 */
function dispatchWorkspaceNew(state: TuiState): TuiOutcome {
  if (state.snapshot.repo === null) {
    state.notice = {
      kind: 'info',
      message: 'Run abx inside a project folder to create a new workspace.',
    };
    return 'redraw';
  }

  return runOutcome(
    workspaceNewArgs(state),
    true,
    'Create a new workspace for this folder',
    currentWorkspaceTarget(state.snapshot.repo),
  );
}

/**
 * Dispatches `abx workspace link` anchored to the currently opened project folder.
 */
function dispatchWorkspaceLink(state: TuiState, workspace: TuiWorkspaceRow): TuiOutcome {
  if (workspace.id === null) {
    return 'unchanged';
  }

  if (state.snapshot.repo === null) {
    state.notice = {
      kind: 'info',
      message: 'Run abx inside a project folder to link a workspace to it.',
    };
    return 'redraw';
  }

  return runOutcome(
    workspaceLinkArgs(state, workspace.id),
    true,
    `Link folder to workspace ${workspace.name}`,
    currentWorkspaceTarget(state.snapshot.repo),
  );
}
