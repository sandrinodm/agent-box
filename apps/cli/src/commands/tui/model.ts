import type {
  TuiClickTarget,
  TuiController,
  TuiOutcome,
  TuiState,
  TuiView,
} from './model.types.ts';
import type { AuthSubTab, BoxSubTab, SystemSubTab, TuiSection, TuiSnapshot } from './tui.types.ts';

import {
  KEY_DOWN,
  KEY_END,
  KEY_EOF,
  KEY_HOME,
  KEY_PAGE_DOWN,
  KEY_PAGE_UP,
  KEY_RESIZE,
  KEY_UP,
  KEY_WHEEL_DOWN,
  KEY_WHEEL_UP,
} from '../wizard/tty.ts';
import { runOutcome } from './actions.ts';
import { LAND_MODES } from './landing-actions.ts';
import { handleModalKey } from './modals.ts';
import { previewCommand } from './preview.ts';
import { collectSessions, currentRepoBoxes, handleSectionAction } from './section-keys.ts';
import {
  captureSelectionKeys,
  currentListLength,
  currentSelection,
  restoreSelections,
  setCurrentSelection,
} from './selection.ts';

/**
 * ASCII keys that exit the TUI immediately from any screen or modal.
 */
const EXIT_KEYS = new Set<number>([3, 4, KEY_EOF]);

/**
 * ASCII keys (`q`, `Q`) that quit the TUI outside text input modals.
 */
const QUIT_KEYS = new Set<number>([0x51, 0x71]);

/**
 * Page-up / page-down stride in list rows.
 */
const PAGE_STEP = 6;

/**
 * Maps ASCII digits `1`..`5` to their top-level sections.
 */
const SECTION_BY_KEY = new Map<number, TuiSection>([
  [0x31, 'repo'],
  [0x32, 'all'],
  [0x33, 'sessions'],
  [0x34, 'auth'],
  [0x35, 'system'],
]);

/**
 * Top-level section order mapped to number keys 1..5.
 */
export const SECTIONS: ReadonlyArray<TuiSection> = ['repo', 'all', 'sessions', 'auth', 'system'];

/**
 * Detail sub-tabs for a selected box.
 */
export const BOX_SUBTABS: ReadonlyArray<BoxSubTab> = ['overview', 'sessions', 'network'];

/**
 * Auth sub-tabs.
 */
export const AUTH_SUBTABS: ReadonlyArray<AuthSubTab> = ['agents', 'renewals'];

/**
 * System sub-tabs.
 */
export const SYSTEM_SUBTABS: ReadonlyArray<SystemSubTab> = ['image', 'workspaces', 'host'];

/**
 * Reports whether the active view displays live dtach session status and needs a session probe.
 */
export function needsSessionProbe(view: Pick<TuiView, 'section' | 'boxSubTab'>): boolean {
  return (
    view.section === 'sessions' ||
    ((view.section === 'repo' || view.section === 'all') && view.boxSubTab === 'sessions')
  );
}

/**
 * Reports whether the active view displays credential renewal status and needs a renewal probe.
 */
export function needsRenewalProbe(view: Pick<TuiView, 'section' | 'authSubTab'>): boolean {
  return view.section === 'auth' && view.authSubTab === 'renewals';
}

/**
 * Creates a pure TUI controller from an initial host snapshot. Starts on `repo` when the launch
 * folder is a valid workspace and falls back to `all` when launched outside a workspace.
 */
export function createTui(snapshot: TuiSnapshot): TuiController {
  const state: TuiState = {
    snapshot,
    section: snapshot.repo !== null ? 'repo' : 'all',
    boxSubTab: 'overview',
    authSubTab: 'agents',
    systemSubTab: 'image',
    selected: { repo: 0, all: 0, sessions: 0, auth: 0, system: 0 },
    selectedRenewals: 0,
    selectedWorkspaces: 0,
    modal: null,
    notice: null,
    selectionShifted: false,
  };
  return {
    view: () => buildView(state),
    isTextInput: () => state.modal?.kind === 'new-box' || state.modal?.kind === 'new-session',
    updateSnapshot: (next, notice) => {
      const previous = captureSelectionKeys(state);
      state.snapshot = next;
      if (state.section === 'repo' && next.repo === null) {
        state.section = 'all';
      }

      restoreSelections(state, previous, notice);
    },
    setNotice: (notice) => {
      state.notice = notice;
    },
    handleKey: (key) => handleKey(state, key),
    handleClick: (target) => handleClick(state, target),
  };
}

/**
 * Builds the immutable view snapshot for rendering.
 */
function buildView(state: TuiState): TuiView {
  const repoBoxes = currentRepoBoxes(state.snapshot);
  const sessions = collectSessions(state.snapshot);
  return {
    snapshot: state.snapshot,
    section: state.section,
    boxSubTab: state.boxSubTab,
    authSubTab: state.authSubTab,
    systemSubTab: state.systemSubTab,
    selectedIndex: currentSelection(state),
    repoBoxes,
    sessions,
    modal: state.modal,
    notice: state.notice,
    previewCommand: previewCommand(state, repoBoxes, sessions),
  };
}

/**
 * Handles one key press, delegating to modal handlers when an overlay is open.
 */
function handleKey(state: TuiState, key: number): TuiOutcome {
  if (EXIT_KEYS.has(key)) {
    return 'quit';
  }

  if (key === KEY_RESIZE) {
    return 'redraw';
  }

  if (state.modal !== null) {
    return handleModalKey(state, state.modal, key);
  }

  if (QUIT_KEYS.has(key)) {
    return 'quit';
  }

  const sectionSwitch = SECTION_BY_KEY.get(key);
  if (sectionSwitch !== undefined) {
    return switchSection(state, sectionSwitch);
  }

  if (key === 9) {
    return cycleSubTab(state);
  }

  if (key === 0x52) {
    return refreshRequest(state);
  }

  if (key === 0x58) {
    return runOutcome(['stop', '--all'], false, 'Stop all running boxes');
  }

  const listOutcome = handleListNavigation(state, key);
  if (listOutcome !== null) {
    return listOutcome;
  }

  return handleSectionAction(state, key);
}

/**
 * Switches top-level section, requesting lazy session or renewal probes when needed.
 */
function switchSection(state: TuiState, target: TuiSection): TuiOutcome {
  state.selectionShifted = false;
  if (target === 'repo' && state.snapshot.repo === null) {
    state.notice = {
      kind: 'info',
      message: state.snapshot.repoUnavailableReason ?? 'This directory cannot hold boxes.',
    };
    return 'redraw';
  }

  if (state.section === target) {
    return 'unchanged';
  }

  state.section = target;
  state.notice = null;
  if (target === 'sessions' && !state.snapshot.sessionsProbed) {
    return { kind: 'refresh', probeSessions: true };
  }

  if (target === 'auth' && state.authSubTab === 'renewals') {
    return { kind: 'refresh', probeRenewals: true };
  }

  return 'redraw';
}

/**
 * Cycles the active section's sub-tab and requests lazy probes if entering sessions or renewals.
 */
function cycleSubTab(state: TuiState): TuiOutcome {
  state.selectionShifted = false;
  if (state.section === 'repo' || state.section === 'all') {
    const next = (BOX_SUBTABS.indexOf(state.boxSubTab) + 1) % BOX_SUBTABS.length;
    state.boxSubTab = BOX_SUBTABS[next] ?? 'overview';
    if (state.boxSubTab === 'sessions' && !state.snapshot.sessionsProbed) {
      return { kind: 'refresh', probeSessions: true };
    }

    return 'redraw';
  }

  if (state.section === 'auth') {
    state.authSubTab = state.authSubTab === 'agents' ? 'renewals' : 'agents';
    if (state.authSubTab === 'renewals') {
      return { kind: 'refresh', probeRenewals: true };
    }

    return 'redraw';
  }

  if (state.section === 'system') {
    const next = (SYSTEM_SUBTABS.indexOf(state.systemSubTab) + 1) % SYSTEM_SUBTABS.length;
    state.systemSubTab = SYSTEM_SUBTABS[next] ?? 'image';
    return 'redraw';
  }

  return 'unchanged';
}

/**
 * Requests a fresh snapshot, including live probes relevant to the current view.
 */
function refreshRequest(state: TuiState): TuiOutcome {
  return {
    kind: 'refresh',
    probeSessions: needsSessionProbe({ section: state.section, boxSubTab: state.boxSubTab }),
    probeRenewals: needsRenewalProbe({ section: state.section, authSubTab: state.authSubTab }),
  };
}

/**
 * Moves selection within the active list on arrow, vi, page, home/end, or wheel keys.
 */
function handleListNavigation(state: TuiState, key: number): TuiOutcome | null {
  const length = currentListLength(state);
  if (length <= 0) {
    return null;
  }

  const current = currentSelection(state);
  const next = nextListIndex(current, length, key);
  if (next === undefined) {
    return null;
  }

  state.selectionShifted = false;
  if (next === current) {
    return 'unchanged';
  }

  setCurrentSelection(state, next);
  state.notice = null;
  return 'redraw';
}

/**
 * Computes the next list index for a navigation key, or undefined for non-navigation keys.
 */
function nextListIndex(current: number, length: number, key: number): number | undefined {
  switch (key) {
    case KEY_UP:
    case 0x6b:
    case KEY_WHEEL_UP:
      return Math.max(0, current - 1);
    case KEY_DOWN:
    case 0x6a:
    case KEY_WHEEL_DOWN:
      return Math.min(length - 1, current + 1);
    case KEY_HOME:
      return 0;
    case KEY_END:
      return length - 1;
    case KEY_PAGE_UP:
      return Math.max(0, current - PAGE_STEP);
    case KEY_PAGE_DOWN:
      return Math.min(length - 1, current + PAGE_STEP);
    default:
      return undefined;
  }
}

/**
 * Applies a mouse click to a rendered hit-target.
 */
function handleClick(state: TuiState, target: TuiClickTarget | undefined): TuiOutcome {
  if (target === undefined) {
    return 'unchanged';
  }

  state.selectionShifted = false;
  if (state.modal !== null) {
    if (
      target.kind === 'modal-option' &&
      state.modal.kind === 'landing-mode' &&
      LAND_MODES[target.index] !== undefined
    ) {
      state.modal.modeIndex = target.index;
      return 'redraw';
    }

    return 'unchanged';
  }

  if (target.kind === 'section') {
    return switchSection(state, target.section);
  }

  if (target.kind === 'subtab') {
    return selectSubTab(state, target.index);
  }

  if (target.kind === 'row') {
    return clickRow(state, target.index);
  }

  return 'unchanged';
}

/**
 * Selects a clicked list row, or triggers its default action if already selected.
 */
function clickRow(state: TuiState, index: number): TuiOutcome {
  const length = currentListLength(state);
  if (index < 0 || index >= length) {
    return 'unchanged';
  }

  const alreadySelected = currentSelection(state) === index;
  setCurrentSelection(state, index);
  state.notice = null;
  if (alreadySelected) {
    return handleSectionAction(state, 13);
  }

  return 'redraw';
}

/**
 * Selects a specific sub-tab by index within the active section.
 */
function selectSubTab(state: TuiState, index: number): TuiOutcome {
  state.selectionShifted = false;
  if (state.section === 'repo' || state.section === 'all') {
    const tab = BOX_SUBTABS[index];
    if (tab === undefined || tab === state.boxSubTab) {
      return 'unchanged';
    }

    state.boxSubTab = tab;
    if (tab === 'sessions' && !state.snapshot.sessionsProbed) {
      return { kind: 'refresh', probeSessions: true };
    }

    return 'redraw';
  }

  if (state.section === 'auth') {
    const tab = AUTH_SUBTABS[index];
    if (tab === undefined || tab === state.authSubTab) {
      return 'unchanged';
    }

    state.authSubTab = tab;
    if (tab === 'renewals') {
      return { kind: 'refresh', probeRenewals: true };
    }

    return 'redraw';
  }

  if (state.section === 'system') {
    const tab = SYSTEM_SUBTABS[index];
    if (tab === undefined || tab === state.systemSubTab) {
      return 'unchanged';
    }

    state.systemSubTab = tab;
    return 'redraw';
  }

  return 'unchanged';
}
