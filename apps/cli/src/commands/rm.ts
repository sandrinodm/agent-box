import { escapeOutput } from '@agent-box/smolvm';
import { join } from 'node:path';
import { isatty } from 'node:tty';

import type { RemovedBox } from '../boxes/removal.ts';
import type { ClassifiedError } from '../output/errors.ts';
import type { Command, CommandContext } from './command.ts';

import { removeBox } from '../boxes/removal.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';
import { classify, formatError } from '../output/errors.ts';
import {
  beginActivity,
  endActivity,
  failActivity,
  failStep,
  reportLine,
  settle,
} from '../output/progress.ts';
import { detail, diagnostic, printResult } from '../output/terminal.ts';
import {
  parseName,
  parseWorkspaceOption,
  withSelectedBox,
  WORKSPACE_FLAG,
  workspaceFlag,
} from './box-selection.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { UsageError } from './usage-error.ts';

/**
 * Skips running-box and unlanded-commit safety checks and allows archiving missing machines.
 */
const FORCE = '--force';

/**
 * Lets rm succeed for a box that is already gone.
 */
const IF_EXISTS = '--if-exists';

/**
 * One box `abx rm --json` deleted. `machine` is "missing" when its machine was already gone.
 */
type RemovedJson = {
  /**
   * The box name.
   */
  name: string;

  /**
   * The box id.
   */
  id: string;

  /**
   * The archived box directory.
   */
  archive: string;

  /**
   * The archived transcript directory.
   */
  transcripts: string;

  /**
   * Whether rm deleted the machine or it was already gone.
   */
  machine: 'deleted' | 'missing';
};

/**
 * A box `abx rm --json` could not delete, with its classified error.
 */
type FailedJson = {
  /**
   * The box name.
   */
  name: string;

  /**
   * Why the box could not be deleted.
   */
  error: ClassifiedError;
};

/**
 * The document `abx rm --json` prints.
 */
type RemoveReport = {
  /**
   * The boxes deleted.
   */
  removed: Array<RemovedJson>;

  /**
   * The boxes that did not exist, with --if-exists.
   */
  absent: Array<string>;

  /**
   * The boxes that could not be deleted.
   */
  failed: Array<FailedJson>;
};

/**
 * Deletes boxes with their machines and host state.
 */
export const removeCommand: Command = {
  /**
   * Command verb invoked as `abx rm`.
   */
  name: 'rm',

  /**
   * One-line description rendered in command listings and `abx help rm`.
   */
  summary: 'Delete a box and its disk; keep its record and transcripts in the archive.',

  /**
   * Invocation synopsis accepting one or more box names and deletion options.
   */
  usage: [`abx rm <box>... [${WORKSPACE_FLAG} WORKSPACE] [--force] [${IF_EXISTS}] [--json]`],

  /**
   * Repeatable box name argument; at least one name is required.
   */
  arguments: [
    {
      name: 'box',
      description:
        'A box of the current workspace, by name; give several to delete them all. ' +
        'A missing box is an error unless --if-exists is given.',
      repeatable: true,
    },
  ],

  /**
   * Flags controlling safety checks, idempotent missing-box handling, and JSON output.
   */
  flags: [
    workspaceFlag(
      'Delete boxes from a registered workspace by id, short id, name, or path without relinking.',
    ),
    flag(
      FORCE,
      'Stop a running box first, and delete guest commits that were never landed. ' +
        'Also archives a box whose machine is missing unless it holds a shared guest login profile.',
    ),
    flag(IF_EXISTS, 'Succeed for a box that does not exist, and list it as absent.'),
    JSON_FLAG,
  ],

  /**
   * Never requires an interactive TTY; suppresses per-box result lines when stdout is not a TTY.
   */
  terminal: 'never',

  /**
   * Checking a stopped Git box for unlanded commits starts it briefly.
   */
  startsBox: true,

  /**
   * The result of rm --json.
   */
  json: {
    description:
      'The boxes deleted, the boxes that did not exist (only with --if-exists), and the boxes ' +
      'that failed. "transcripts" is the archived transcript directory. With several boxes and ' +
      'a failure, the document is still printed and abx exits 1 without an error envelope; ' +
      'each failed entry carries its own error.',
    shape: {
      removed: [
        {
          name: 'string',
          id: 'string',
          archive: 'string',
          transcripts: 'string',
          machine: 'deleted | missing',
        },
      ],
      absent: ['string'],
      failed: [
        {
          name: 'string',
          error: { code: 'string', message: 'string', hint: 'string | null', retryable: 'boolean' },
        },
      ],
    },
  },

  /**
   * Help notes explaining safety checks, transcript archiving, idempotency, and workspace scope.
   */
  notes: [
    'Without --force, rm refuses a running box and a Git box with commits that abx land never ' +
      'landed. Checking a stopped Git box starts it briefly. Uncommitted guest changes and ' +
      'scratch box files are not checked.',
    'rm moves the box directory, with its box.json and agent transcripts, into the archive ' +
      'directory of its workspace under $ABX_HOME/workspaces. Transcripts are never deleted by rm.',
    `With ${IF_EXISTS}, removing a box that is already gone succeeds, so rm can be repeated.`,
    `Run from the workspace that owns the box, pass -C DIR, or pass ${WORKSPACE_FLAG} WORKSPACE ` +
      'to target an unlinked or missing-folder workspace directly.',
  ],

  /**
   * Example invocations shown at the bottom of `abx help rm`.
   */
  examples: [
    'abx rm fix-auth',
    'abx rm old-task spike --force',
    `abx rm old-task ${WORKSPACE_FLAG} c9e7bfe9 --force`,
    `abx rm fix-auth ${IF_EXISTS} --json`,
  ],

  /**
   * Validates box names, removes each box in order, and returns 0 on full success or 1 on partial
   * JSON failure. Throws UsageError when no box names are given and rethrows single-box failures.
   */
  run: (args, context) => {
    const names = args.positionals.map((name) => parseName(name, 'box'));
    if (names.length === 0) {
      throw new UsageError('Name the boxes to delete: abx rm <box>... [--force].');
    }

    const workspace = parseWorkspaceOption(args, context.scratch);
    const json = args.has(JSON_FLAG.name);
    const result: RemoveReport = { removed: [], absent: [], failed: [] };
    beginActivity(
      'Remove',
      names.length > 1 ? names.map((name) => escapeOutput(name)).join(', ') : undefined,
    );
    const options = {
      force: args.has(FORCE),
      ifExists: args.has(IF_EXISTS),
      json,
      count: names.length,
      workspace,
    };
    for (const name of names) {
      removeOne(context, name, options, result);
    }

    const failures = result.failed.length;
    if (failures > 0) {
      failActivity();
      if (json) {
        printJson(result);
        return 1;
      }

      throw new Error(`Could not delete ${failures} of ${names.length} boxes.`);
    }

    const count = result.removed.length;
    endActivity(
      names.length > 1 && !json ? `Deleted ${count} ${count === 1 ? 'box' : 'boxes'}.` : undefined,
    );
    if (json) {
      printJson(result);
    }

    return 0;
  },
};

/**
 * How rm treats each box: `count` is how many boxes the command names.
 */
type RemoveOneOptions = {
  /**
   * Skip the safety checks.
   */
  force: boolean;

  /**
   * Record a box that does not exist as absent.
   */
  ifExists: boolean;

  /**
   * Print nothing on stdout until the JSON document.
   */
  json: boolean;

  /**
   * The number of boxes the command names.
   */
  count: number;

  /**
   * Optional registered workspace target (id, short id, name, or path).
   */
  workspace: string | undefined;
};

/**
 * Deletes one box and records the outcome. A failure is rethrown when rm names a single box, and
 * otherwise reported and recorded so the other boxes are still deleted.
 */
const removeOne = (
  context: CommandContext,
  name: string,
  options: RemoveOneOptions,
  result: RemoveReport,
): void => {
  const { force, ifExists, json, count, workspace } = options;
  const expectedId =
    context.boxConstraint?.kind === 'remove' ? context.boxConstraint.boxId : undefined;
  try {
    const removed = withSelectedBox(context, { name, workspace }, (ctx, selected) =>
      removeBox(ctx, selected, { force, expectedId }),
    );
    settle();
    result.removed.push(removedJson(name, removed));
    if (!json) {
      reportRemoved(count, removedMessage(name, removed));
    }
  } catch (error) {
    if (ifExists && classify(error).code === 'no-box') {
      result.absent.push(name);
      if (!json) {
        reportRemoved(count, `${escapeOutput(name)} does not exist.`);
      }

      return;
    }

    if (count === 1) {
      throw error;
    }

    if (!failStep(`${escapeOutput(name)}: ${formatError(error)}`)) {
      console.error(diagnostic('Remove failed', `${escapeOutput(name)}: ${formatError(error)}`));
    }

    const classified = classify(error);
    recordDiagnostic({ event: 'box-failed', box: name, code: classified.code }, error);
    result.failed.push({ name, error: classified });
  }
};

/**
 * Prints one removal: a report line among several boxes, else the result on a terminal.
 */
const reportRemoved = (count: number, message: string): void => {
  const shown = count > 1 && reportLine(detail(message));
  if (!shown && isatty(1)) {
    printResult('Remove', message);
  }
};

/**
 * The `--json` entry of a deleted box.
 */
const removedJson = (name: string, removed: RemovedBox): RemovedJson => ({
  name,
  id: removed.id,
  archive: removed.archive,
  transcripts: join(removed.archive, 'transcripts'),
  machine: removed.machineMissing ? 'missing' : 'deleted',
});

/**
 * Reports where a removed box's transcripts are kept. A box whose machine was already missing is
 * archived too, so a machine that reappears later has no mount source and must be deleted with
 * smolvm.
 */
const removedMessage = (name: string, removed: RemovedBox): string => {
  const kept = `Its transcripts remain in ${escapeOutput(join(removed.archive, 'transcripts'))}.`;
  const missing = removed.machineMissing
    ? ` Its machine ${escapeOutput(removed.machine)} was already missing; if it reappears, it ` +
      'has no transcript directory any more and must be deleted with smolvm.'
    : '';
  return `Deleted ${escapeOutput(name)}. ${kept}${missing}`;
};
