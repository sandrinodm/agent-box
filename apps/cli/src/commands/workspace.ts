import { escapeOutput } from '@agent-box/smolvm';
import { basename } from 'node:path';
import { isatty } from 'node:tty';

import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { BoxCounts } from '../workspaces/link.ts';
import type { Command, CommandContext, JsonOutput } from './command.ts';
import type { ParsedArgs } from './flags.ts';

import { copyWarning, resolveWorkspace } from '../boxes/host.ts';
import { checkHome, openHome } from '../home.ts';
import { foot, notice, printResult, terminalPage } from '../output/terminal.ts';
import {
  countBoxes,
  countLiveBoxes,
  findLinkTarget,
  linkWorkspace,
  newWorkspace,
  shortId,
} from '../workspaces/link.ts';
import { readMarker } from '../workspaces/marker.ts';
import { findWorkspace, refreshWorkspace } from '../workspaces/registry.ts';
import { flag, unexpectedArgument } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';
import { workspaceListCommand } from './workspace-list.ts';

/**
 * The option of `link` and `new` that overrides their protective refusal.
 */
const FORCE = '--force';

/**
 * The title of every human report of this command.
 */
const TITLE = 'Workspace';

/**
 * The syntax of `abx workspace link`, shown in help and in its usage error.
 */
const LINK_USAGE = 'abx workspace link <name | id | path> [--force]';

/**
 * The report for a folder without a marker.
 */
const NO_WORKSPACE =
  'No workspace yet. The first box started here creates one; abx workspace link adopts an ' +
  'existing one.';

/**
 * What `abx workspace --json` prints for the current folder.
 */
export type CurrentJson = {
  /**
   * The id in the folder's marker, or null without a marker.
   */
  id: string | null;

  /**
   * Whether the folder is a Git repository or a scratch folder.
   */
  kind: WorkspaceKind;

  /**
   * The basename of `folder`.
   */
  name: string;

  /**
   * The folder that holds the marker directory.
   */
  folder: string;

  /**
   * Whether the registry has a record for the id.
   */
  registered: boolean;

  /**
   * The folder the registry records, which differs from `folder` in a copy.
   */
  recordedPath: string | null;

  /**
   * The workspace directory below `$ABX_HOME/workspaces`.
   */
  directory: string | null;

  /**
   * The live and archived box counts.
   */
  boxes: BoxCounts;
};

/**
 * What `workspace link --json` and `workspace new --json` print.
 */
const changeJsonOutput = (): JsonOutput => ({
  description:
    'The workspace this folder now belongs to: its id, the folder, and its live and archived ' +
    'box counts.',
  shape: { id: 'string', path: 'string', boxes: { live: 'number', archived: 'number' } },
});

/**
 * The `--json` result of linking a folder to a workspace or giving it a new one.
 */
const changeJson = (home: string, id: string, path: string) => ({
  id,
  path,
  boxes: countBoxes(home, id),
});

/**
 * Attaches the current folder to a registered workspace.
 */
const linkSubcommand: Command = {
  /**
   * Subcommand verb invoked as `abx workspace link`.
   */
  name: 'link',

  /**
   * One-line description rendered in subcommand listings and `abx help workspace link`.
   */
  summary: 'Attach this folder to an existing workspace and its boxes.',

  /**
   * Invocation synopsis accepting the target workspace selector and optional `--force` / `--json`.
   */
  usage: [`${LINK_USAGE} [--json]`],

  /**
   * Required selector identifying the registered workspace to adopt.
   */
  arguments: [
    {
      name: 'name | id | path',
      description:
        'The workspace: its id, the first 8 characters of the id, its directory name below ' +
        '$ABX_HOME/workspaces, the folder it records, or its name.',
    },
  ],

  /**
   * Safety-override and JSON output flags for `abx workspace link`.
   */
  flags: [
    flag(
      FORCE,
      'Take the workspace even though the folder it records still carries its marker. That ' +
        'folder then looks like a copy.',
    ),
    JSON_FLAG,
  ],

  /**
   * Linking a workspace is non-interactive and never requires a TTY.
   */
  terminal: 'never',

  /**
   * The workspace the folder now belongs to.
   */
  json: changeJsonOutput(),

  /**
   * Help notes explaining when to link and which conflicting states are refused.
   */
  notes: [
    'Use it after moving or re-cloning a folder whose workspace marker was lost, or after ' +
      'copying a folder whose boxes should follow the copy.',
    'Refused when the workspace belongs to the other kind of folder, when this folder already ' +
      'belongs to a workspace with live boxes, and, in Git, when a live box starts from a commit ' +
      'this repository does not have. Box directories never move.',
  ],

  /**
   * Example invocations by workspace name and forced short id.
   */
  examples: ['abx workspace link my-app', 'abx workspace link 3f2a9c1e --force'],

  /**
   * Validates the target selector, links the current folder to the workspace under the home lock,
   * and prints the updated workspace details.
   */
  run: (args, context) => {
    const [target, extra] = args.positionals;
    if (target === undefined) {
      throw new UsageError(`Name the workspace: ${LINK_USAGE}. See abx workspace ls.`);
    }

    if (extra !== undefined) {
      throw unexpectedArgument('workspace link', extra);
    }

    const home = openHome();
    const workspace = resolveWorkspace({ scratch: context.scratch });
    const linked = linkWorkspace(home, context.lock, {
      workspace,
      target: findLinkTarget(home, target),
      force: args.has(FORCE),
    });
    if (args.has(JSON_FLAG.name)) {
      printJson(changeJson(home, linked.record.id, workspace.path));
      return 0;
    }

    const live = countLiveBoxes(home, linked.record.id);
    printResult(
      TITLE,
      `Linked ${escapeOutput(workspace.path)} to workspace ${escapeOutput(linked.record.name)} ` +
        `(${shortId(linked.record.id)}) with ${live} live ${live === 1 ? 'box' : 'boxes'}.`,
    );
    return 0;
  },
};

/**
 * Gives the current folder a fresh workspace id.
 */
const newSubcommand: Command = {
  /**
   * Subcommand verb invoked as `abx workspace new`.
   */
  name: 'new',

  /**
   * One-line description rendered in subcommand listings and `abx help workspace new`.
   */
  summary: 'Give this folder a new, empty workspace.',

  /**
   * Invocation synopsis accepting optional `--force` and `--json` flags.
   */
  usage: ['abx workspace new [--force] [--json]'],

  /**
   * Safety-override and JSON output flags for `abx workspace new`.
   */
  flags: [
    flag(
      FORCE,
      'Replace the workspace even when this folder owns it and it has live boxes. They stay ' +
        'under $ABX_HOME and abx workspace link brings them back.',
    ),
    JSON_FLAG,
  ],

  /**
   * Creating a new workspace marker is non-interactive and never requires a TTY.
   */
  terminal: 'never',

  /**
   * The workspace the folder now belongs to.
   */
  json: changeJsonOutput(),

  /**
   * Help notes explaining how `new` separates a copied folder from the original workspace.
   */
  notes: [
    'Use it in a copied folder that should not share boxes with the original. The original ' +
      'keeps its workspace and boxes.',
  ],

  /**
   * Example invocation shown at the end of `abx help workspace new`.
   */
  examples: ['abx workspace new'],

  /**
   * Rejects positional arguments, writes a fresh workspace id for the current folder, and prints
   * the new workspace summary.
   */
  run: (args, context) => {
    rejectArguments('workspace new', args);
    const home = openHome();
    const workspace = resolveWorkspace({ scratch: context.scratch });
    const created = newWorkspace(home, context.lock, workspace, { force: args.has(FORCE) });
    if (args.has(JSON_FLAG.name)) {
      printJson(changeJson(home, created.id, workspace.path));
      return 0;
    }

    const record = created.previous?.record;
    const left = record
      ? ` Workspace ${shortId(record.id)} keeps its boxes at ${escapeOutput(record.path)}.`
      : '';
    printResult(
      TITLE,
      `Gave ${escapeOutput(workspace.path)} the new workspace ${shortId(created.id)}.${left}`,
    );
    return 0;
  },
};

/**
 * Shows, lists and changes the workspace a folder's boxes belong to.
 */
export const workspaceCommand: Command = {
  /**
   * Top-level command verb invoked as `abx workspace`.
   */
  name: 'workspace',

  /**
   * One-line description rendered in command listings and `abx help workspace`.
   */
  summary: 'Show or change the workspace that holds the boxes of this folder.',

  /**
   * Combined invocation synopses for inspecting the current workspace and its subcommands.
   */
  usage: [
    'abx workspace [--json]',
    ...workspaceListCommand.usage,
    LINK_USAGE,
    ...newSubcommand.usage,
  ],

  /**
   * Supported flags when `abx workspace` is run without a subcommand (`--json` only).
   */
  flags: [JSON_FLAG],

  /**
   * Inspecting the current workspace never requires an interactive terminal.
   */
  terminal: 'never',

  /**
   * Registered subcommands dispatched by the first positional argument (`ls`, `link`, `new`).
   */
  subcommands: [workspaceListCommand, linkSubcommand, newSubcommand],

  /**
   * Schema and semantics for the JSON object emitted by `abx workspace --json`.
   */
  json: {
    description:
      'The workspace of the current folder. "id" is null when the folder has no marker yet, ' +
      'and "registered" is false until a box is created. "recordedPath" is the folder the ' +
      'registry records, which differs from "folder" in a copy. "directory" is the state ' +
      'directory below $ABX_HOME/workspaces, or null.',
    shape: {
      id: 'string | null',
      kind: 'git | scratch',
      name: 'string',
      folder: 'string',
      registered: 'boolean',
      recordedPath: 'string | null',
      directory: 'string | null',
      boxes: { live: 'number', archived: 'number' },
    },
  },

  /**
   * Help notes explaining Git and scratch workspace marker locations and `--no-git` behavior.
   */
  notes: [
    'A workspace is the identity a Git repository or scratch folder keeps in a marker file: ' +
      '.git/abx/workspace.json for Git, .abx/workspace.json for a scratch folder. Its boxes ' +
      'live under $ABX_HOME/workspaces and follow the marker when the folder moves.',
    'With --no-git inside a Git checkout, the scratch marker is written to ' +
      '.abx/workspace.json in the working tree as an untracked file. Outside Git, scratch ' +
      'boxes belong to the exact current directory and start with an empty /work.',
  ],

  /**
   * Example invocations for showing, listing, and resetting workspaces.
   */
  examples: ['abx workspace', 'abx workspace ls', 'abx workspace new'],

  /**
   * Rejects unknown subcommand words, reads the current folder's workspace state, and prints it.
   */
  run: (args, context) => {
    const [first] = args.positionals;
    if (first !== undefined) {
      throw unknownSubcommand(first);
    }

    const current = readCurrent(context);
    if (args.has(JSON_FLAG.name)) {
      printJson(current);
    } else {
      printCurrent(current);
    }

    return 0;
  },
};

/**
 * Reads the current folder's marker and registry record without creating anything. Refreshes the
 * record of a moved folder and warns when the folder looks like a copy, as every resolve does. This
 * is the `abx workspace --json` document.
 */
export function readCurrent(
  context: Pick<CommandContext, 'scratch' | 'lock'>,
  options: { readOnly?: boolean } = {},
): CurrentJson {
  const home = checkHome();
  const workspace = resolveWorkspace({ scratch: context.scratch });
  const name = basename(workspace.path);
  const id = readMarker(workspace.markerDirectory);
  let resolved;
  if (id !== undefined) {
    if (options.readOnly) {
      resolved = findWorkspace(home, id);
    } else {
      const refreshed = refreshWorkspace(home, context.lock, {
        id,
        kind: workspace.kind,
        name,
        path: workspace.path,
      });
      if (refreshed?.copiedFrom !== undefined) {
        notice(copyWarning(workspace.path, refreshed.copiedFrom));
      }

      resolved = refreshed;
    }
  }

  return {
    id: id ?? null,
    kind: workspace.kind,
    name,
    folder: workspace.path,
    registered: resolved !== undefined,
    recordedPath: resolved?.record.path ?? null,
    directory: resolved?.directory ?? null,
    boxes: resolved ? countBoxes(home, resolved.record.id) : { live: 0, archived: 0 },
  };
}

/**
 * Prints the current workspace as aligned fields on a terminal, or `field<TAB>value` lines.
 */
function printCurrent(current: CurrentJson): void {
  if (current.id === null) {
    console.log(isatty(1) ? terminalPage(TITLE) + '\n' + foot(NO_WORKSPACE) : NO_WORKSPACE);
    return;
  }

  const fields = currentFields({ ...current, id: current.id });
  if (!isatty(1)) {
    for (const [label, value] of fields) {
      console.log(`${label.toLowerCase()}\t${value}`);
    }

    return;
  }

  const width = Math.max(...fields.map(([label]) => label.length));
  console.log(terminalPage(TITLE));
  console.log('');
  for (const [label, value] of fields) {
    console.log(`  ${label.padEnd(width)}  ${value}`);
  }
}

/**
 * The labelled human fields of a folder with a marker, with every value read from disk escaped.
 */
function currentFields(current: CurrentJson & { id: string }): Array<[string, string]> {
  const { id, kind, name, folder, recordedPath, directory, boxes } = current;
  return [
    ['Id', id],
    ['Name', escapeOutput(name)],
    ['Kind', kind],
    ['Folder', escapeOutput(folder)],
    [
      'Recorded',
      recordedPath === null ? 'not registered until the first box' : escapeOutput(recordedPath),
    ],
    ['State', directory === null ? '-' : escapeOutput(directory)],
    ['Boxes', `${boxes.live} live, ${boxes.archived} archived`],
  ];
}

/**
 * Throws a usage error for any positional argument.
 */
function rejectArguments(command: string, args: ParsedArgs): void {
  const [extra] = args.positionals;
  if (extra !== undefined) {
    throw unexpectedArgument(command, extra);
  }
}

/**
 * The usage error for a word that is not a subcommand.
 */
function unknownSubcommand(word: string): UsageError {
  const names = workspaceCommand.subcommands?.map((entry) => entry.name) ?? [];
  return new UsageError(
    `Unknown workspace subcommand ${JSON.stringify(word)}.${didYouMean(word, names)} ` +
      `Choose ${names.join(', ')}. See abx help workspace.`,
  );
}
