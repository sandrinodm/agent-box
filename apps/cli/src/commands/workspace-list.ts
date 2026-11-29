import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { BoxCounts, FolderStatus } from '../workspaces/link.ts';
import type { ListedWorkspace } from '../workspaces/registry.ts';
import type { Command } from './command.ts';

import { checkHome } from '../home.ts';
import { foot, section, terminalPage } from '../output/terminal.ts';
import { countBoxes, folderStatus, shortId } from '../workspaces/link.ts';
import { listWorkspaces } from '../workspaces/registry.ts';
import { unexpectedArgument } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';

/**
 * The title of the terminal listing.
 */
const TITLE = 'Workspaces';

/**
 * The columns of the terminal listing.
 */
const HEADERS = ['NAME', 'KIND', 'LIVE', 'ARCHIVED', 'STATUS', 'ID', 'PATH'];

/**
 * The placeholder for a value a damaged row does not have.
 */
const UNKNOWN = '-';

/**
 * The status of a workspace directory whose `workspace.json` cannot be read.
 */
const DAMAGED = 'damaged';

/**
 * The words the human listing prints for each status.
 */
const STATUS_TEXT: Record<ListStatus, string> = {
  /**
   * Recorded folder exists and its marker matches this workspace id.
   */
  ok: 'ok',

  /**
   * Recorded folder path does not exist on disk.
   */
  'missing-folder': 'missing folder',

  /**
   * Recorded folder exists, but its marker is missing, unreadable, or belongs to another workspace.
   */
  'id-differs': 'id differs',

  /**
   * Workspace metadata under `$ABX_HOME/workspaces` could not be read or parsed.
   */
  damaged: DAMAGED,
};

/**
 * The status of one listed workspace directory.
 */
type ListStatus = FolderStatus | typeof DAMAGED;

/**
 * One row of `abx workspace ls --json`. A damaged row has only `directory`, `status` and `message`.
 */
type ListJsonRow = {
  /**
   * The workspace id, or null for a damaged row.
   */
  id: string | null;

  /**
   * The recorded folder name.
   */
  name: string | null;

  /**
   * Whether the workspace is a Git repository or a scratch folder.
   */
  kind: WorkspaceKind | null;

  /**
   * The folder the registry records.
   */
  path: string | null;

  /**
   * The workspace directory below `$ABX_HOME/workspaces`.
   */
  directory: string;

  /**
   * When a box of the workspace was last created or launched.
   */
  lastUsed: string | null;

  /**
   * How the recorded folder relates to the workspace now.
   */
  status: ListStatus;

  /**
   * The live and archived box counts.
   */
  boxes: BoxCounts;

  /**
   * Why a damaged row could not be read; null otherwise.
   */
  message: string | null;
};

/**
 * Lists every registered workspace with its folder status and box counts.
 */
export const workspaceListCommand: Command = {
  /**
   * Subcommand verb invoked as `abx workspace ls`.
   */
  name: 'ls',

  /**
   * One-line description rendered in subcommand listings and `abx help workspace ls`.
   */
  summary: 'List every registered workspace.',

  /**
   * Invocation synopsis accepting only the optional `--json` flag.
   */
  usage: ['abx workspace ls [--json]'],

  /**
   * Supported flags for `abx workspace ls` (`--json` only).
   */
  flags: [JSON_FLAG],

  /**
   * Listing workspaces never requires an interactive terminal.
   */
  terminal: 'never',

  /**
   * Schema and semantics for the JSON object emitted by `abx workspace ls --json`.
   */
  json: {
    description:
      'Every directory below $ABX_HOME/workspaces. "status" is "ok" when the folder at "path" ' +
      'carries the workspace marker, "missing-folder" when the folder is gone, "id-differs" ' +
      'when its marker is missing, invalid or names another workspace, and "damaged" when the ' +
      'workspace.json is unreadable; a damaged row has null fields besides "directory" and ' +
      '"message".',
    shape: {
      workspaces: [
        {
          id: 'string | null',
          name: 'string | null',
          kind: 'git | scratch | null',
          path: 'string | null',
          directory: 'string',
          lastUsed: 'string | null',
          status: 'ok | missing-folder | id-differs | damaged',
          boxes: { live: 'number', archived: 'number' },
          message: 'string | null',
        },
      ],
    },
  },

  /**
   * Help notes describing the tab-separated non-TTY output format.
   */
  notes: [
    'Without --json and without a terminal, prints one tab-separated row per workspace: name, ' +
      'kind, live and archived box counts, status, short id and path.',
  ],

  /**
   * Example invocations for table and JSON workspace listings.
   */
  examples: ['abx workspace ls', 'abx workspace ls --json'],

  /**
   * Rejects positional arguments, enumerates workspace directories under `$ABX_HOME`, and prints
   * either the JSON payload or a human table.
   */
  run: (args) => {
    const [extra] = args.positionals;
    if (extra !== undefined) {
      throw unexpectedArgument('workspace ls', extra);
    }

    const home = checkHome();
    const rows = listWorkspaces(home).map((entry) => listRow(home, entry));
    if (args.has(JSON_FLAG.name)) {
      printJson({ workspaces: rows });
    } else {
      printRows(rows);
    }

    return 0;
  },
};

/**
 * Builds the row of one workspace directory, reading its folder status and box counts.
 */
function listRow(home: string, entry: ListedWorkspace): ListJsonRow {
  if (!('record' in entry)) {
    return {
      id: null,
      name: null,
      kind: null,
      path: null,
      directory: entry.directory,
      lastUsed: null,
      status: DAMAGED,
      boxes: { live: 0, archived: 0 },
      message: entry.error,
    };
  }

  const { record, directory } = entry;
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    path: record.path,
    directory,
    lastUsed: record.lastUsed,
    status: folderStatus(record),
    boxes: countBoxes(home, record.id),
    message: null,
  };
}

/**
 * Prints a table on a terminal, or one tab-separated line per row otherwise.
 */
function printRows(rows: Array<ListJsonRow>): void {
  const fields = rows.map(rowFields);
  if (!isatty(1)) {
    for (const row of fields) {
      console.log(row.join('\t'));
    }

    return;
  }

  console.log(terminalPage(TITLE));
  console.log('');
  if (rows.length === 0) {
    console.log('No workspaces yet.');
    console.log(foot('The first box started in a folder registers its workspace.'));
    return;
  }

  const widths = HEADERS.map((header, index) =>
    fields.reduce((width, row) => Math.max(width, row[index]?.length ?? 0), header.length),
  );
  console.log(section(formatRow(HEADERS, widths)));
  for (const row of fields) {
    console.log(formatRow(row, widths));
  }
}

/**
 * The human columns of a row, with every value read from disk escaped.
 */
function rowFields(row: ListJsonRow): Array<string> {
  return [
    display(row.name),
    row.kind ?? UNKNOWN,
    String(row.boxes.live),
    String(row.boxes.archived),
    STATUS_TEXT[row.status],
    row.id === null ? UNKNOWN : shortId(row.id),
    escapeOutput(row.path ?? row.directory),
  ];
}

/**
 * Escapes a value for the terminal, showing a missing one as a dash.
 */
function display(value: string | null): string {
  return value === null ? UNKNOWN : escapeOutput(value);
}

/**
 * Pads every column but the last to its width.
 */
function formatRow(fields: Array<string>, widths: Array<number>): string {
  return fields
    .map((field, index) => (index === fields.length - 1 ? field : field.padEnd(widths[index] ?? 0)))
    .join('  ');
}
