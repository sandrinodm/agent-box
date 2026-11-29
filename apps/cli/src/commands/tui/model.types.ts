import type { BoxDispatchConstraint } from '../command.ts';
import type {
  AuthSubTab,
  BoxSubTab,
  ExpectedTarget,
  SystemSubTab,
  TuiBox,
  TuiSection,
  TuiSession,
  TuiSnapshot,
} from './tui.types.ts';

export type { ExpectedTarget } from './tui.types.ts';

/**
 * One flattened row in the machine-wide Sessions view.
 */
export type TuiSessionEntry = {
  /**
   * Running box that owns this session.
   */
  box: TuiBox;

  /**
   * Recorded session metadata and live status.
   */
  session: TuiSession;
};

/**
 * Active interactive overlay modal inside the TUI.
 */
export type TuiModal =
  | {
      /**
       * Discriminant for creating and attaching a new box.
       */
      kind: 'new-box';

      /**
       * Workspace and active checkout displayed when the creation dialog opened.
       */
      target: ExpectedTarget;

      /**
       * Selected index into `AGENT_NAMES`.
       */
      agentIndex: number;

      /**
       * Optional user-entered box name.
       */
      name: string;

      /**
       * Caret offset within `name`.
       */
      cursor: number;

      /**
       * Selected network mode fixed at box creation.
       */
      network: 'restricted' | 'off';

      /**
       * Inline validation message, or null.
       */
      error: string | null;
    }
  | {
      /**
       * Discriminant for opening an additional named session inside a box.
       */
      kind: 'new-session';

      /**
       * Target box where the new dtach session will run.
       */
      box: TuiBox;

      /**
       * Selected index into `SESSION_PROGRAMS`.
       */
      programIndex: number;

      /**
       * Session name passed to `-s`.
       */
      name: string;

      /**
       * Caret offset within `name`.
       */
      cursor: number;

      /**
       * Inline validation message, or null.
       */
      error: string | null;
    }
  | {
      /**
       * Discriminant for choosing how to review or land a Git box's commits.
       */
      kind: 'landing-mode';

      /**
       * Command using the chosen mode.
       */
      verb: 'diff' | 'land';

      /**
       * Target Git box.
       */
      box: TuiBox;

      /**
       * Workspace and active checkout displayed when the dialog opened.
       */
      target: ExpectedTarget;

      /**
       * Selected index into `LAND_MODES`.
       */
      modeIndex: number;
    }
  | {
      /**
       * Discriminant for confirming box removal.
       */
      kind: 'remove';

      /**
       * Target box to remove.
       */
      box: TuiBox;

      /**
       * Workspace identity displayed when the confirmation opened.
       */
      target: ExpectedTarget;

      /**
       * Immutable UUID of the box the user is confirming.
       */
      boxId: string;

      /**
       * Whether `--force` will be passed to `abx rm`.
       */
      force: boolean;
    };

/**
 * Transient feedback message displayed above the footer.
 */
export type TuiNotice = {
  /**
   * Severity controlling the footer color.
   */
  kind: 'info' | 'error';

  /**
   * Plain display message.
   */
  message: string;
};

/**
 * Clickable hit-region reported by the renderer.
 */
export type TuiClickTarget =
  | {
      /**
       * Top-level section tab click.
       */
      kind: 'section';

      /**
       * Target section.
       */
      section: TuiSection;
    }
  | {
      /**
       * Sub-tab click inside the active section.
       */
      kind: 'subtab';

      /**
       * Zero-based sub-tab index.
       */
      index: number;
    }
  | {
      /**
       * List row click inside the active view.
       */
      kind: 'row';

      /**
       * Zero-based item index.
       */
      index: number;
    }
  | {
      /**
       * Selectable option row inside an open modal.
       */
      kind: 'modal-option';

      /**
       * Zero-based modal option index.
       */
      index: number;
    };

/**
 * Immutable view model handed to `renderTui` on every frame.
 */
export type TuiView = {
  /**
   * Latest read-only host snapshot.
   */
  snapshot: TuiSnapshot;

  /**
   * Active top-level section.
   */
  section: TuiSection;

  /**
   * Active detail sub-tab for Repo and All Boxes.
   */
  boxSubTab: BoxSubTab;

  /**
   * Active sub-tab for Auth.
   */
  authSubTab: AuthSubTab;

  /**
   * Active sub-tab for System.
   */
  systemSubTab: SystemSubTab;

  /**
   * Active list cursor index for the current section/sub-tab.
   */
  selectedIndex: number;

  /**
   * Boxes belonging to the currently opened workspace.
   */
  repoBoxes: ReadonlyArray<TuiBox>;

  /**
   * Flattened sessions across all running boxes.
   */
  sessions: ReadonlyArray<TuiSessionEntry>;

  /**
   * Active modal overlay, or null.
   */
  modal: TuiModal | null;

  /**
   * Latest transient status or error notice, or null.
   */
  notice: TuiNotice | null;

  /**
   * Equivalent `$ abx ...` CLI command for the current selection or modal.
   */
  previewCommand: string;
};

/**
 * Result of handling a key or click event.
 */
export type TuiOutcome =
  | 'unchanged'
  | 'redraw'
  | 'quit'
  | {
      /**
       * Reloads the host snapshot without leaving the alternate screen.
       */
      kind: 'refresh';

      /**
       * Whether to probe live dtach sockets inside running boxes.
       */
      probeSessions?: boolean;

      /**
       * Whether to inspect credential renewal workers on running boxes.
       */
      probeRenewals?: boolean;
    }
  | {
      /**
       * Leaves the alternate screen permanently and hands off PTY via `execve`.
       */
      kind: 'attach';

      /**
       * CLI arguments passed to `dispatch`.
       */
      args: Array<string>;

      /**
       * Human-readable `abx ...` shell string.
       */
      command: string;

      /**
       * Expected workspace identity verified immediately before dispatch.
       */
      readonly expectedTarget?: ExpectedTarget | undefined;

      /**
       * Any additional box constraint enforced under the dispatched command's lock.
       */
      readonly boxConstraint?: BoxDispatchConstraint | undefined;
    }
  | {
      /**
       * Suspends the alternate screen, runs one CLI command, and re-enters the TUI.
       */
      kind: 'run';

      /**
       * CLI arguments passed to `dispatch`.
       */
      args: Array<string>;

      /**
       * Human-readable `abx ...` shell string.
       */
      command: string;

      /**
       * Whether to pause for Enter before returning to the alternate screen.
       */
      pauseAfter: boolean;

      /**
       * Short description shown in the completion notice.
       */
      summary: string;

      /**
       * Expected workspace identity verified immediately before dispatch.
       */
      readonly expectedTarget?: ExpectedTarget | undefined;

      /**
       * Any additional box constraint enforced under the dispatched command's lock.
       */
      readonly boxConstraint?: BoxDispatchConstraint | undefined;
    };

/**
 * Pure TUI state controller driven by the terminal loop.
 */
export type TuiController = {
  /**
   * Returns the current view state for rendering.
   */
  view: () => TuiView;

  /**
   * Whether the active modal accepts free-form text input.
   */
  isTextInput: () => boolean;

  /**
   * Replaces the underlying host snapshot after a refresh or command run.
   */
  updateSnapshot: (snapshot: TuiSnapshot, notice?: TuiNotice) => void;

  /**
   * Sets a transient status or error notice.
   */
  setNotice: (notice: TuiNotice | null) => void;

  /**
   * Applies one decoded key code.
   */
  handleKey: (key: number) => TuiOutcome;

  /**
   * Applies one mouse click on a rendered hit-target.
   */
  handleClick: (target: TuiClickTarget | undefined) => TuiOutcome;
};

/**
 * Mutable internal state shared across TUI state modules.
 */
export type TuiState = {
  /**
   * Latest host snapshot.
   */
  snapshot: TuiSnapshot;

  /**
   * Active top-level section.
   */
  section: TuiSection;

  /**
   * Active box detail sub-tab.
   */
  boxSubTab: BoxSubTab;

  /**
   * Active auth sub-tab.
   */
  authSubTab: AuthSubTab;

  /**
   * Active system sub-tab.
   */
  systemSubTab: SystemSubTab;

  /**
   * Per-section list selection indices.
   */
  selected: Record<TuiSection, number>;

  /**
   * Selected index within Auth -> Renewals.
   */
  selectedRenewals: number;

  /**
   * Selected index within System -> Workspaces.
   */
  selectedWorkspaces: number;

  /**
   * Active modal overlay, or null.
   */
  modal: TuiModal | null;

  /**
   * Transient notice message, or null.
   */
  notice: TuiNotice | null;

  /**
   * Whether the active list's previously selected item disappeared on the latest refresh.
   */
  selectionShifted: boolean;
};
