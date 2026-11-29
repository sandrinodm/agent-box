import type { AgentName } from '@agent-box/agent-api';
import type { NetworkPolicy } from '@agent-box/network';

import type { ExpectedWorkspaceTarget } from '../../boxes/expected-workspace.ts';
import type { Requirement } from '../../platform/requirements.ts';
import type { ImageReadiness, NextStep } from '../../status/readiness.ts';
import type { WorkspaceKind } from '../../workspaces/identity.ts';
import type { BoxCounts, FolderStatus } from '../../workspaces/link.ts';

/**
 * Top-level sections of the full-environment TUI, ordered by keys 1 through 5.
 */
export type TuiSection = 'repo' | 'all' | 'sessions' | 'auth' | 'system';

/**
 * Detail sub-tabs for a selected box in Repo or All Boxes.
 */
export type BoxSubTab = 'overview' | 'sessions' | 'network';

/**
 * Sub-tabs in the Auth section.
 */
export type AuthSubTab = 'agents' | 'renewals';

/**
 * Sub-tabs in the System section.
 */
export type SystemSubTab = 'image' | 'workspaces' | 'host';

/**
 * Workspace identity and optional new-box name verified before dispatching a mutating TUI action.
 */
export type ExpectedTarget = ExpectedWorkspaceTarget & {
  /**
   * Box name being created, verified not to already exist in the workspace.
   */
  readonly createBoxName?: string | undefined;
};

/**
 * Current checkout or scratch directory metadata read without starting any VM.
 */
export type TuiRepoInfo = {
  /**
   * Whether the launch folder is a Git checkout or a scratch folder.
   */
  kind: WorkspaceKind;

  /**
   * Registered workspace id if a marker exists.
   */
  workspaceId: string | undefined;

  /**
   * Display name of the repository or directory.
   */
  name: string;

  /**
   * Canonical shared workspace path for marker and registry identity.
   */
  workspacePath: string;

  /**
   * Canonical root of the checkout or scratch folder whose state is displayed.
   */
  checkoutPath: string;

  /**
   * Checked-out branch name without `refs/heads/`, or null on detached HEAD / scratch.
   */
  branch: string | null;

  /**
   * Full base commit object ID in Git workspaces, or null for scratch.
   */
  head: string | null;

  /**
   * Count of uncommitted paths in the host working tree, or null if unavailable.
   */
  dirtyCount: number | null;

  /**
   * Checkout warning such as an unborn branch or copied workspace marker.
   */
  warning?: string | undefined;
};

/**
 * One terminal session recorded on a box.
 */
export type TuiSession = {
  /**
   * Session socket name.
   */
  name: string;

  /**
   * Agent name, `shell`, or `root-shell`.
   */
  program: string;

  /**
   * Conversation identifier recorded for this session.
   */
  conversation: string;

  /**
   * Whether the conversation ID was confirmed by a launch.
   */
  conversationState: 'pending' | 'confirmed';

  /**
   * Live dtach status, or null if not probed or unreachable.
   */
  running: boolean | null;
};

/**
 * One box entry across any workspace, including incomplete or diagnostic machines.
 */
export type TuiBox = {
  /**
   * Box name.
   */
  name: string;

  /**
   * Immutable box UUID from its host record, if readable.
   */
  id: string | undefined;

  /**
   * Owning workspace id.
   */
  workspaceId: string;

  /**
   * Owning workspace display name.
   */
  workspaceName: string;

  /**
   * Owning workspace folder path, if known.
   */
  workspacePath: string | undefined;

  /**
   * Owning workspace kind, if known.
   */
  workspaceKind: WorkspaceKind | undefined;

  /**
   * Whether the box belongs to the currently opened folder.
   */
  inCurrentWorkspace: boolean;

  /**
   * Box record health.
   */
  status: 'ready' | 'incomplete' | 'error' | 'missing-state';

  /**
   * Machine state reported by smolvm, or null when unavailable.
   */
  state: string | null;

  /**
   * Backing smolvm machine name, or null.
   */
  machine: string | null;

  /**
   * Git task branch (`agent/<name>`) for Git boxes, or null for scratch.
   */
  branch: string | null;

  /**
   * Base commit recorded on creation, or null.
   */
  base: string | null;

  /**
   * Last landed commit recorded by `abx land`, or null.
   */
  landed: string | null;

  /**
   * Network policy, or null for incomplete/diagnostic entries.
   */
  network: NetworkPolicy | null;

  /**
   * Granted agent names.
   */
  agents: ReadonlyArray<string>;

  /**
   * Human-readable credential access lines.
   */
  access: ReadonlyArray<string>;

  /**
   * Recorded terminal sessions for this box.
   */
  sessions: ReadonlyArray<TuiSession>;

  /**
   * Diagnostic error message when `status` is `error` or `missing-state`.
   */
  message: string | null;
};

/**
 * One authentication mode row for an agent or GitHub.
 */
export type TuiAuthMode = {
  /**
   * Provider name.
   */
  provider: string;

  /**
   * Mode identifier (`api-key`, `device`, `oauth`, etc.).
   */
  mode: string;

  /**
   * Mode category.
   */
  kind: 'credential' | 'host-login' | 'native-login' | 'unsupported';

  /**
   * Access route, or null when unsupported.
   */
  access: 'masked' | 'global' | 'local' | null;

  /**
   * Verification or support status.
   */
  status: string;

  /**
   * Whether this exact route is currently saved in `config.toml`.
   */
  configured: boolean;

  /**
   * Short description of the mode.
   */
  description: string;
};

/**
 * Machine-wide authentication status for one agent or GitHub.
 */
export type TuiAuthSubject = {
  /**
   * Agent name or `github`.
   */
  id: AgentName | 'github';

  /**
   * Display name.
   */
  label: string;

  /**
   * Whether the active base image contains this agent (always true for GitHub).
   */
  inImage: boolean;

  /**
   * Whether the agent is both installed in the image and configured.
   */
  ready: boolean;

  /**
   * Saved configuration summary, or null when unconfigured.
   */
  configured: {
    provider: string;
    mode: string;
    access: string;
    profile: string | null;
  } | null;

  /**
   * Every mode and access route available for this subject.
   */
  modes: ReadonlyArray<TuiAuthMode>;

  /**
   * Error explaining why authentication status could not be inspected, if any.
   */
  readonly error?: string | null;
};

/**
 * Live credential renewal status for one running box.
 */
export type TuiBoxRenewal = {
  /**
   * Box name.
   */
  box: string;

  /**
   * Owning workspace UUID.
   */
  readonly workspaceId: string;

  /**
   * Owning workspace display name.
   */
  workspaceName: string;

  /**
   * Owning workspace folder path, if known.
   */
  workspacePath: string | undefined;

  /**
   * Owning workspace kind.
   */
  workspaceKind: WorkspaceKind | undefined;

  /**
   * Whether this box belongs to the current workspace.
   */
  inCurrentWorkspace: boolean;

  /**
   * Backend machine state.
   */
  machine: string;

  /**
   * Observed renewal worker state.
   */
  worker: string;

  /**
   * Suggested recovery action, if any.
   */
  action: string | null;

  /**
   * Per-agent bound credential observations.
   */
  credentials: ReadonlyArray<{
    agent: AgentName;
    state: string;
    expiresAt: number | null;
  }>;

  /**
   * Inspection error when renewal status could not be read for this box, or null.
   */
  readonly error: string | null;
};

/**
 * One workspace row from the host registry.
 */
export type TuiWorkspaceRow = {
  /**
   * Workspace UUID, or null when damaged.
   */
  id: string | null;

  /**
   * Workspace display name.
   */
  name: string;

  /**
   * Workspace kind, or null when damaged.
   */
  kind: WorkspaceKind | null;

  /**
   * Recorded host folder path, or null when damaged.
   */
  path: string | null;

  /**
   * Folder health status.
   */
  status: FolderStatus | 'damaged';

  /**
   * Live and archived box counts.
   */
  boxes: BoxCounts;

  /**
   * Whether this entry is the currently opened folder.
   */
  current: boolean;

  /**
   * Damage message, if any.
   */
  message: string | null;
};

/**
 * Host platform and readiness metadata.
 */
export type TuiHostInfo = {
  /**
   * Operating system (`darwin`, `linux`, `other`).
   */
  os: string;

  /**
   * Host CPU architecture.
   */
  arch: string;

  /**
   * Target guest architecture.
   */
  guestArch: string;

  /**
   * Machine-readable host support value (`supported`, `refuse`).
   */
  support: string;

  /**
   * `$ABX_HOME` directory path.
   */
  homePath: string;

  /**
   * Stored layout version, or null when missing or empty.
   */
  homeLayout: number | null;

  /**
   * Whether the home directory currently exists on disk.
   */
  homeExists: boolean;

  /**
   * Detected smolvm version string, or null when unavailable.
   */
  backendVersion: string | null;

  /**
   * Whether the detected smolvm binary satisfies the supported version range.
   */
  backendSupported: boolean;

  /**
   * Diagnostic error from probing smolvm, or null when supported.
   */
  backendError: string | null;

  /**
   * Host requirement checks.
   */
  requirements: ReadonlyArray<Requirement>;

  /**
   * Ordered setup next steps.
   */
  next: ReadonlyArray<NextStep>;
};

/**
 * Complete read-only environment snapshot rendered by the TUI.
 */
export type TuiSnapshot = {
  /**
   * Current directory chosen with `-C`, if any.
   */
  directory: string | undefined;

  /**
   * Current checkout or scratch workspace, or null when launched outside a valid workspace (for
   * example in `$HOME`).
   */
  repo: TuiRepoInfo | null;

  /**
   * Why the current folder cannot hold boxes, when `repo` is null.
   */
  repoUnavailableReason: string | null;

  /**
   * Active base image readiness, or null when image metadata is damaged.
   */
  image: ImageReadiness | null;

  /**
   * All managed boxes across all workspaces plus orphan diagnostic machines.
   */
  boxes: ReadonlyArray<TuiBox>;

  /**
   * Whether live dtach sessions have been probed for running boxes.
   */
  sessionsProbed: boolean;

  /**
   * Machine-wide authentication subjects (6 agents + GitHub).
   */
  auth: ReadonlyArray<TuiAuthSubject>;

  /**
   * Error explaining why machine-wide authentication status could not be read, or null.
   */
  readonly authError: string | null;

  /**
   * Renewal reports for running boxes with renewable bindings.
   */
  renewals: ReadonlyArray<TuiBoxRenewal>;

  /**
   * Whether box renewal status has not been probed, succeeded, or could not be read.
   */
  readonly renewalsStatus: 'unprobed' | 'ok' | 'unavailable';

  /**
   * Error explaining why box renewal status is unavailable, or null.
   */
  readonly renewalsError: string | null;

  /**
   * All registered workspaces on this host.
   */
  workspaces: ReadonlyArray<TuiWorkspaceRow>;

  /**
   * Host platform and dependency readiness.
   */
  host: TuiHostInfo;
};
