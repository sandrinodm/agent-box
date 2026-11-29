import type { TuiNotice, TuiSessionEntry, TuiState } from './model.types.ts';
import type { TuiAuthSubject, TuiBox, TuiBoxRenewal, TuiWorkspaceRow } from './tui.types.ts';

import { collectSessions, currentRepoBoxes } from './section-keys.ts';

/**
 * Default refresh notice that may be replaced by a selection-shift warning when a row disappears.
 */
const PLAIN_REFRESH_NOTICE = 'Refreshed environment state.';

/**
 * Notice shown when the active list's previously selected item disappeared across a refresh.
 */
const SELECTION_SHIFTED_NOTICE =
  'Previous selection is no longer present; review the highlighted item.';

/**
 * Stable identity keys captured from every selectable list before replacing a snapshot.
 */
export type SelectionKeys = {
  /**
   * Key of the selected box in Repo.
   */
  readonly repo: string | undefined;

  /**
   * Key of the selected box in All Boxes.
   */
  readonly all: string | undefined;

  /**
   * Key of the selected row in Sessions.
   */
  readonly sessions: string | undefined;

  /**
   * Key of the selected subject in Auth -> Agents.
   */
  readonly auth: string | undefined;

  /**
   * Key of the selected row in Auth -> Renewals.
   */
  readonly renewals: string | undefined;

  /**
   * Key of the selected row in System -> Workspaces.
   */
  readonly workspaces: string | undefined;
};

/**
 * Restored list index and whether a previously selected item disappeared into a different row.
 */
type RestoreResult = {
  /**
   * Restored zero-based index.
   */
  readonly index: number;

  /**
   * True when the previous item is gone and another item now occupies the clamped index.
   */
  readonly shifted: boolean;
};

/**
 * Captures the stable identity of the highlighted item in every selectable list.
 */
export function captureSelectionKeys(state: TuiState): SelectionKeys {
  const repoBox = currentRepoBoxes(state.snapshot)[state.selected.repo];
  const allBox = state.snapshot.boxes[state.selected.all];
  const session = collectSessions(state.snapshot)[state.selected.sessions];
  const authSubject = state.snapshot.auth[state.selected.auth];
  const renewal = state.snapshot.renewals[state.selectedRenewals];
  const workspace = state.snapshot.workspaces[state.selectedWorkspaces];
  return {
    repo: repoBox === undefined ? undefined : boxKey(repoBox),
    all: allBox === undefined ? undefined : boxKey(allBox),
    sessions: session === undefined ? undefined : sessionKey(session),
    auth: authSubject === undefined ? undefined : authKey(authSubject),
    renewals: renewal === undefined ? undefined : renewalKey(renewal),
    workspaces: workspace === undefined ? undefined : workspaceKey(workspace),
  };
}

/**
 * Restores every list selection by stable identity after replacing `state.snapshot`, recording
 * `selectionShifted` if the active list's item disappeared into a different row.
 */
export function restoreSelections(
  state: TuiState,
  previous: SelectionKeys,
  notice?: TuiNotice,
): void {
  const repo = restoreIndex(
    currentRepoBoxes(state.snapshot),
    state.selected.repo,
    previous.repo,
    boxKey,
  );
  const all = restoreIndex(state.snapshot.boxes, state.selected.all, previous.all, boxKey);
  const sessions = restoreIndex(
    collectSessions(state.snapshot),
    state.selected.sessions,
    previous.sessions,
    sessionKey,
  );
  const auth = restoreIndex(state.snapshot.auth, state.selected.auth, previous.auth, authKey);
  const renewals = restoreIndex(
    state.snapshot.renewals,
    state.selectedRenewals,
    previous.renewals,
    renewalKey,
  );
  const workspaces = restoreIndex(
    state.snapshot.workspaces,
    state.selectedWorkspaces,
    previous.workspaces,
    workspaceKey,
  );

  state.selected.repo = repo.index;
  state.selected.all = all.index;
  state.selected.sessions = sessions.index;
  state.selected.auth = auth.index;
  state.selectedRenewals = renewals.index;
  state.selectedWorkspaces = workspaces.index;

  const activeShifted = isActiveListShifted(state, {
    repo: repo.shifted,
    all: all.shifted,
    sessions: sessions.shifted,
    auth: auth.shifted,
    renewals: renewals.shifted,
    workspaces: workspaces.shifted,
  });
  state.selectionShifted = activeShifted;

  const isPlainRefresh =
    notice === undefined || (notice.kind === 'info' && notice.message === PLAIN_REFRESH_NOTICE);
  if (activeShifted && isPlainRefresh) {
    state.notice = { kind: 'info', message: SELECTION_SHIFTED_NOTICE };
  } else if (notice !== undefined) {
    state.notice = notice;
  }
}

/**
 * Returns the active row index for the currently visible list.
 */
export function currentSelection(state: TuiState): number {
  if (state.section === 'auth' && state.authSubTab === 'renewals') {
    return state.selectedRenewals;
  }

  if (state.section === 'system' && state.systemSubTab === 'workspaces') {
    return state.selectedWorkspaces;
  }

  return state.selected[state.section];
}

/**
 * Sets the active row index for the currently visible list.
 */
export function setCurrentSelection(state: TuiState, index: number): void {
  if (state.section === 'auth' && state.authSubTab === 'renewals') {
    state.selectedRenewals = index;
    return;
  }

  if (state.section === 'system' && state.systemSubTab === 'workspaces') {
    state.selectedWorkspaces = index;
    return;
  }

  state.selected[state.section] = index;
}

/**
 * Returns the number of selectable items in the currently visible list.
 */
export function currentListLength(state: TuiState): number {
  if (state.section === 'repo') {
    return currentRepoBoxes(state.snapshot).length;
  }

  if (state.section === 'all') {
    return state.snapshot.boxes.length;
  }

  if (state.section === 'sessions') {
    return collectSessions(state.snapshot).length;
  }

  if (state.section === 'auth') {
    return state.authSubTab === 'agents'
      ? state.snapshot.auth.length
      : state.snapshot.renewals.length;
  }

  return state.systemSubTab === 'workspaces' ? state.snapshot.workspaces.length : 0;
}

/**
 * Computes the stable identity key for a box row.
 */
function boxKey(box: TuiBox): string {
  const suffix = box.status === 'missing-state' ? (box.machine ?? '') : '';
  return `${box.workspaceId}\0${box.name}\0${suffix}`;
}

/**
 * Computes the stable identity key for a flattened session row.
 */
function sessionKey(item: TuiSessionEntry): string {
  return `${item.box.workspaceId}\0${item.box.name}\0${item.session.program}\0${item.session.name}`;
}

/**
 * Computes the stable identity key for an authentication subject row.
 */
function authKey(subject: TuiAuthSubject): string {
  return subject.id;
}

/**
 * Computes the stable identity key for a box renewal row.
 */
function renewalKey(renewal: TuiBoxRenewal): string {
  return `${renewal.workspaceId}\0${renewal.box}`;
}

/**
 * Computes the stable identity key for a registered workspace row.
 */
function workspaceKey(ws: TuiWorkspaceRow): string {
  return ws.id ?? `${ws.name}\0${ws.path ?? ''}\0${ws.message ?? ''}`;
}

/**
 * Finds `previousKey` in `items` or clamps `previousIndex`, flagging when a different item took its
 * place.
 */
function restoreIndex<T>(
  items: ReadonlyArray<T>,
  previousIndex: number,
  previousKey: string | undefined,
  keyOf: (item: T) => string,
): RestoreResult {
  if (items.length === 0) {
    return { index: 0, shifted: false };
  }

  if (previousKey !== undefined) {
    const found = items.findIndex((item) => keyOf(item) === previousKey);
    if (found >= 0) {
      return { index: found, shifted: false };
    }

    return { index: clampIndex(previousIndex, items.length), shifted: true };
  }

  return { index: clampIndex(previousIndex, items.length), shifted: false };
}

/**
 * Clamps a list index into `[0, length - 1]` or returns 0 for an empty list.
 */
function clampIndex(value: number, length: number): number {
  if (length <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(value, length - 1));
}

/**
 * Reports whether the currently visible list experienced a selection shift.
 */
function isActiveListShifted(
  state: TuiState,
  shifted: {
    repo: boolean;
    all: boolean;
    sessions: boolean;
    auth: boolean;
    renewals: boolean;
    workspaces: boolean;
  },
): boolean {
  if (state.section === 'repo') {
    return shifted.repo;
  }

  if (state.section === 'all') {
    return shifted.all;
  }

  if (state.section === 'sessions') {
    return shifted.sessions;
  }

  if (state.section === 'auth') {
    return state.authSubTab === 'agents' ? shifted.auth : shifted.renewals;
  }

  return state.systemSubTab === 'workspaces' ? shifted.workspaces : false;
}
