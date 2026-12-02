import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import type { WorkspaceKind } from '../workspaces/identity.ts';

import { theme } from '../output/style.ts';
import { detail, foot, section, terminalPage } from '../output/terminal.ts';

/**
 * Column headers for a single-workspace terminal listing; `--all` appends `WORKSPACE`.
 */
const BOX_HEADERS = ['BOX', 'STATE', 'NETWORK'];

/**
 * Placeholder cell rendered when a box has no known network policy or workspace path.
 */
const UNKNOWN = '-';

/**
 * Fields every listed row has. The kind and path come from the workspace registry; the path falls
 * back to the one the box recorded.
 */
export type RowBase = {
  /**
   * The box name.
   */
  name: string;

  /**
   * The id of the workspace that owns the box.
   */
  workspaceId: string;

  /**
   * The registered kind, or undefined for a workspace the registry does not know.
   */
  workspaceKind: WorkspaceKind | undefined;

  /**
   * The registered folder, or the folder the box recorded.
   */
  workspacePath: string | undefined;
};

/**
 * Resolved listing row for a ready box, an unfinished creation, or a host-state diagnostic.
 */
export type BoxRow = RowBase &
  (
    | {
        kind: 'ready';
        state: string;
        network: { mode: string; hosts: ReadonlyArray<string> };
        machine: string;
        access: Array<string>;
        connectors: ReadonlyArray<string>;
        sessions: Array<SessionJson> | null | undefined;
      }
    | { kind: 'incomplete' }
    | { kind: 'diagnostic'; status: 'error' | 'missing-state'; message: string }
  );

/**
 * Workspace and optional box filter for non-`--all` listings.
 */
export type BoxScope = {
  /**
   * Registered workspace identifier, or empty string when the current workspace is unregistered.
   */
  workspaceId: string;

  /**
   * Optional box name filter, or undefined to include every box in the workspace.
   */
  name: string | undefined;

  /**
   * Whether the scoped workspace is a scratch directory rather than a Git checkout.
   */
  scratch: boolean;
};

/**
 * A recorded terminal session of a box, for `ls --sessions`. `running` is null when the guest could
 * not be asked.
 */
export type SessionJson = {
  /**
   * The session name.
   */
  name: string;

  /**
   * The agent, shell or root-shell the session runs.
   */
  program: string;

  /**
   * The conversation id recorded for the session.
   */
  conversation: string;

  /**
   * Whether the agent confirmed the conversation; updated on the next launch.
   */
  conversationState: 'pending' | 'confirmed';

  /**
   * Whether the session is live in the guest, or null when unknown.
   */
  running: boolean | null;
};

/**
 * Collected rows and the scope used to title terminal output.
 */
export type Listing = {
  /**
   * Resolved box and diagnostic rows in display order.
   */
  rows: Array<BoxRow>;

  /**
   * Active workspace scope, or undefined when `--all` listed every workspace.
   */
  scope: BoxScope | undefined;
};

/**
 * Renders the listing as tab-separated lines when stdout is not a TTY, or as a formatted terminal
 * page with an empty-state hint when stdout is interactive.
 */
export function printBoxes(
  { rows, scope }: Listing,
  { all, forcedScratch }: { all: boolean; forcedScratch: boolean },
): void {
  if (!isatty(1)) {
    for (const row of rows) {
      console.log(boxRecord(row, all));
    }

    return;
  }

  console.log(terminalPage(listTitle(scope)));
  console.log('');
  if (rows.length === 0) {
    console.log('No managed boxes.');
    console.log(foot(`Start a box with ${forcedScratch ? 'abx --no-git shell' : 'abx shell'}.`));
    return;
  }

  printBoxTable(rows, all);
}

/**
 * Computes the terminal page heading for the active scope or `--all`.
 */
function listTitle(scope: BoxScope | undefined): string {
  if (scope === undefined) {
    return 'Boxes · All workspaces';
  }

  if (scope.name !== undefined) {
    return 'Boxes · ' + scope.name;
  }

  return scope.scratch ? 'Scratch boxes · Current directory' : 'Boxes · Current repository';
}

/**
 * Prints aligned box columns and indented detail notes for each row to an interactive terminal.
 */
function printBoxTable(rows: Array<BoxRow>, all: boolean): void {
  const entries = rows.map((row) => terminalBoxRow(row, all));
  const columns = entries.reduce((count, { fields }) => Math.max(count, fields.length), 0);
  const headers = (all ? [...BOX_HEADERS, 'WORKSPACE'] : BOX_HEADERS).slice(0, columns);
  const widths = headers.map((header, index) =>
    entries.reduce(
      (width, { fields }) =>
        fields.length === 1 ? width : Math.max(width, fields[index]?.length ?? 0),
      header.length,
    ),
  );
  console.log(section(formatBoxRow(headers, widths)));
  for (const { fields, notes } of entries) {
    console.log(formatBoxRow(fields, widths));
    for (const [index, note] of notes.entries()) {
      const line = index === notes.length - 1 ? foot(note) : detail(theme.branch) + note;
      console.log('  ' + line);
    }
  }
}

/**
 * Formats one row into table cells and sub-line notes for interactive terminal display.
 */
function terminalBoxRow(row: BoxRow, all: boolean) {
  const workspace = all ? [displayWorkspace(row)] : [];
  if (row.kind === 'ready') {
    return {
      fields: [row.name, row.state, row.network.mode, ...workspace],
      notes: [
        'Machine  ' + row.machine,
        ...row.access.map((entry) => 'Access   ' + entry),
        ...row.connectors.map((agent) => 'Access   ' + agent + ' account connectors'),
        ...(row.sessions ?? []).map(sessionNote),
      ],
    };
  }

  if (row.kind === 'incomplete') {
    return { fields: [row.name, 'incomplete', UNKNOWN, ...workspace], notes: [] };
  }

  return { fields: [row.name], notes: [row.message] };
}

/**
 * Formats one row as a single tab-separated record for non-TTY stdout.
 */
function boxRecord(row: BoxRow, all: boolean): string {
  const head = all ? [row.name, displayWorkspace(row)] : [row.name];
  if (row.kind === 'ready') {
    return [...head, row.state, row.network.mode, row.machine, ...row.access].join('\t');
  }

  if (row.kind === 'incomplete') {
    return [...head, 'incomplete'].join('\t');
  }

  return [...head, row.message].join('\t');
}

/**
 * Returns the escaped workspace path for display, or `-` when unknown.
 */
const displayWorkspace = (row: BoxRow): string =>
  row.workspacePath === undefined ? UNKNOWN : escapeOutput(row.workspacePath);

/**
 * One box in `abx ls --json`, before `sessions` is added. Fields that only a ready box has are null
 * for incomplete and diagnostic rows.
 */
export type BoxJson = {
  /**
   * The box name.
   */
  readonly name: string;

  /**
   * The registered workspace folder, or the one the box recorded; null when neither is known.
   */
  readonly workspace: string | null;

  /**
   * The id of the workspace that owns the box.
   */
  readonly workspaceId: string;

  /**
   * The registered workspace kind, or null for a workspace the registry does not know.
   */
  readonly kind: WorkspaceKind | null;

  /**
   * `ready`, `incomplete` for an unfinished creation, or a host-state diagnostic.
   */
  readonly status: 'ready' | 'incomplete' | 'error' | 'missing-state';

  /**
   * The machine state as smolvm reported it, escaped for output.
   */
  readonly state: string | null;

  /**
   * The recorded network mode and allowed hosts.
   */
  readonly network: { readonly mode: string; readonly hosts: ReadonlyArray<string> } | null;

  /**
   * The smolvm machine name.
   */
  readonly machine: string | null;

  /**
   * Human-readable credential and mount access lines; empty unless the box is ready.
   */
  readonly access: ReadonlyArray<string>;

  /**
   * Agents whose account connectors the box turned on; empty unless the box is ready.
   */
  readonly connectors: ReadonlyArray<string>;

  /**
   * The diagnostic message for an error or missing-state row.
   */
  readonly message: string | null;
};

/**
 * Serializes one listing row into the object shape emitted by `abx ls --json` (without `sessions`).
 * Every branch lists the keys in the declared order, so each runtime serializes them alike.
 */
export function jsonRow(row: BoxRow): BoxJson {
  const common = {
    name: row.name,
    workspace: row.workspacePath ?? null,
    workspaceId: row.workspaceId,
    kind: row.workspaceKind ?? null,
  };
  if (row.kind === 'ready') {
    return {
      ...common,
      status: 'ready' as const,
      state: row.state,
      network: { mode: row.network.mode, hosts: row.network.hosts },
      machine: row.machine,
      access: row.access,
      connectors: row.connectors,
      message: null,
    };
  }

  if (row.kind === 'incomplete') {
    return {
      ...common,
      status: 'incomplete' as const,
      state: null,
      network: null,
      machine: null,
      access: [],
      connectors: [],
      message: null,
    };
  }

  return {
    ...common,
    status: row.status,
    state: null,
    network: null,
    machine: null,
    access: [],
    connectors: [],
    message: row.message,
  };
}

/**
 * Pads every column except the last to its computed width and joins cells with two spaces.
 */
const formatBoxRow = (fields: Array<string>, widths: Array<number>): string =>
  fields
    .map((field, index) => (index === fields.length - 1 ? field : field.padEnd(widths[index] ?? 0)))
    .join('  ');

/**
 * Describes a session in the terminal table of `ls --sessions`.
 */
const sessionNote = (session: SessionJson): string => {
  let state = 'unknown';
  if (session.running !== null) {
    state = session.running ? 'live' : 'ended';
  }

  return `Session  ${escapeOutput(session.name)} (${escapeOutput(session.program)}) ${state}`;
};
