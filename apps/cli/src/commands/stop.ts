import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import type { Host } from '../boxes/host.ts';
import type { BoxAddress } from '../boxes/state.ts';
import type { StopResult } from '../boxes/stop.ts';
import type { ClassifiedError } from '../output/errors.ts';
import type { Command } from './command.ts';

import { shellWord } from '../boxes/command-hint.ts';
import { listBoxAddresses, readBox, requireBox, withBoxLock } from '../boxes/state.ts';
import { stopBox } from '../boxes/stop.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';
import { classify, formatError } from '../output/errors.ts';
import { beginActivity, endActivity, failActivity, failStep, step } from '../output/progress.ts';
import { diagnostic, printResult } from '../output/terminal.ts';
import {
  allBoxesFlag,
  BOX_ARGUMENT,
  parseBoxScope,
  parseWorkspaceOption,
  withSelectedBox,
  WORKSPACE_FLAG,
  workspaceFlag,
} from './box-selection.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';

/**
 * Flag that overrides active-process and policy-verification safety checks when stopping a box.
 */
const FORCE = '--force';

/**
 * Lets stop succeed for a named box that does not exist.
 */
const IF_EXISTS = '--if-exists';

/**
 * One box in `abx stop --json`. `id` is null for a box that does not exist.
 */
type StopJson = {
  /**
   * The box name.
   */
  name: string;

  /**
   * The box id, or null for a box that does not exist.
   */
  id: string | null;

  /**
   * What the stop did.
   */
  result: StopResult | 'absent';
};

/**
 * The document `abx stop --json` prints.
 */
type StopReport = {
  /**
   * One entry per box that was stopped or found stopped or absent.
   */
  results: Array<StopJson>;

  /**
   * The boxes that could not be stopped, with their classified errors.
   */
  failed: Array<{ name: string; error: ClassifiedError }>;
};

/**
 * Stops a selected box or all managed boxes while preserving their disks.
 */
export const stopCommand: Command = {
  /**
   * Command verb invoked as `abx stop`.
   */
  name: 'stop',

  /**
   * One-line description rendered in command listings and `abx help stop`.
   */
  summary: 'Stop a box and keep its disk.',

  /**
   * Invocation synopsis accepting a box name or `--all` plus stop options.
   */
  usage: [`abx stop [box | --all] [${WORKSPACE_FLAG} WORKSPACE] [--force] [${IF_EXISTS}] [--json]`],

  /**
   * Optional box name argument; omitted to target the sole box in the workspace or paired with
   * `--all`.
   */
  arguments: [BOX_ARGUMENT],

  /**
   * Scope, safety-override, idempotency, and JSON output flags for `abx stop`.
   */
  flags: [
    allBoxesFlag('Stop managed boxes across all repositories and scratch directories.'),
    workspaceFlag(
      'Stop a box in a registered workspace by id, short id, name, or path without relinking.',
    ),
    flag(
      FORCE,
      'Override the safety checks: stop a box with active guest processes, or force-stop one ' +
        'whose policy cannot be verified. Unflushed guest writes may be lost.',
    ),
    flag(IF_EXISTS, 'Succeed for a named box that does not exist, reporting it as absent.'),
    JSON_FLAG,
  ],

  /**
   * Stopping boxes is non-interactive and never requires a TTY.
   */
  terminal: 'never',

  /**
   * The result of stop --json.
   */
  json: {
    description:
      'One result per box: "stopped", "already-stopped", "force-stopped" (a running box whose ' +
      'policy could not be verified, with --force), or "absent" (with --if-exists; "id" is ' +
      'null). With --all and a failure, the document is still printed and abx exits 1 without ' +
      'an error envelope; each failed entry carries its own error.',
    shape: {
      results: [
        {
          name: 'string',
          id: 'string | null',
          result: 'stopped | already-stopped | force-stopped | absent',
        },
      ],
      failed: [
        {
          name: 'string',
          error: { code: 'string', message: 'string', hint: 'string | null', retryable: 'boolean' },
        },
      ],
    },
  },

  /**
   * Help notes explaining workspace scoping, disk preservation, and idempotent repeats.
   */
  notes: [
    `Stop a box in the current workspace, another one with -C DIR, or an unlinked workspace with ${WORKSPACE_FLAG} WORKSPACE. ` +
      'Use --all from any directory to stop every managed box.',
    'Stopping keeps the disk. Use abx rm to delete a box and its disk.',
    `Stopping a stopped box succeeds. With ${IF_EXISTS}, so does stopping a box that does not ` +
      'exist, so stop can be repeated.',
  ],

  /**
   * Example invocations for single-box, `-C`, and idempotent JSON stops.
   */
  examples: [
    'abx stop fix-auth',
    'abx -C ~/src/app stop fix-auth',
    `abx stop fix-auth ${IF_EXISTS} --json`,
  ],

  /**
   * Stops either all managed boxes or the selected box, reporting human or JSON results.
   */
  run: (args, context) => {
    const { name, all } = parseBoxScope('stop', args, context.scratch);
    const workspace = parseWorkspaceOption(args, context.scratch);
    const force = args.has(FORCE);
    const json = args.has(JSON_FLAG.name);
    if (all) {
      const report = stopAllBoxes(context.openHost({ create: false }), force, json);
      if (json) {
        printJson(report);
      }

      return report.failed.length > 0 ? 1 : 0;
    }

    beginActivity('Stop');
    const report: StopReport = { results: [], failed: [] };
    try {
      withSelectedBox(context, { name, workspace }, (ctx, selected) => {
        step(`Stop ${escapeOutput(selected)}`);
        const box = requireBox(ctx.home, ctx.workspaceId, selected);
        const result = stopBox(ctx, box, { force });
        report.results.push({ name: selected, id: box.id, result });
        if (!json && isatty(1)) {
          printResult('Stop', stoppedMessage(selected, result));
        }
      });
    } catch (error) {
      if (name === undefined || !args.has(IF_EXISTS) || classify(error).code !== 'no-box') {
        throw error;
      }

      report.results.push({ name, id: null, result: 'absent' });
      if (!json && isatty(1)) {
        printResult('Stop', `${escapeOutput(name)} does not exist.`);
      }
    }

    endActivity(undefined, { ifShown: true });
    if (json) {
      printJson(report);
    }

    return 0;
  },
};

/**
 * Stops each saved box under its lock and reports individual and aggregate failures. Without
 * `json`, a failure throws after every box was tried; with it, the failures are returned for the
 * caller to print.
 */
export const stopAllBoxes = (host: Host, force: boolean, json = false): StopReport => {
  const report: StopReport = { results: [], failed: [] };
  const addresses = listBoxAddresses(host.home);
  beginActivity('Stop', 'all boxes');
  for (const address of addresses) {
    try {
      step(`Stop ${escapeOutput(address.name)}`);
      const entry = withBoxLock(host.lock, host.home, address, () =>
        stopBoxAt(host, address, force),
      );
      report.results.push(entry);
    } catch (error) {
      const name = escapeOutput(address.name);
      const reason = `${name}: ${formatError(error)} (${retryLocation(host, address)})`;
      if (!failStep(reason)) {
        console.error(
          diagnostic(
            'Stop failed',
            `Could not stop ${name} (${retryLocation(host, address)}). ${formatError(error)}`,
          ),
        );
      }

      const classified = classify(error);
      recordDiagnostic({ event: 'box-failed', box: address.name, code: classified.code }, error);
      report.failed.push({ name: address.name, error: classified });
    }
  }

  const failures = report.failed.length;
  if (failures > 0) {
    failActivity();
    if (json) {
      return report;
    }

    throw new Error(`Could not stop ${failures} of the selected boxes.`);
  }

  const count = addresses.length;
  const noun = count === 1 ? 'box' : 'boxes';
  const message = count ? `Stopped ${count} ${noun}.` : 'No managed boxes.';
  if (json) {
    endActivity(undefined, { ifShown: true });
  } else if (isatty(1)) {
    printResult('Stop', message);
  } else {
    endActivity(message);
  }

  return report;
};

/**
 * Loads the box state for `address` (throwing if absent), stops its VM, and returns the `--json`
 * entry. Callers must hold the box lock.
 */
function stopBoxAt(host: Host, { workspaceId, name }: BoxAddress, force: boolean): StopJson {
  const box = requireBox(host.home, workspaceId, name);
  return { name, id: box.id, result: stopBox(host, box, { force }) };
}

/**
 * The terminal result of stopping one box.
 */
function stoppedMessage(name: string, result: StopResult): string {
  const box = escapeOutput(name);
  if (result === 'already-stopped') {
    return `${box} was already stopped.`;
  }

  return result === 'force-stopped' ? `Force-stopped ${box}.` : `Stopped ${box}.`;
}

/**
 * Names the workspace to retry from: its path when the state records one, else the workspace id.
 */
function retryLocation(host: Host, address: BoxAddress): string {
  try {
    const workspacePath = readBox(host.home, address.workspaceId, address.name)?.workspacePath;
    if (workspacePath !== undefined) {
      const directory = escapeOutput(shellWord(workspacePath));
      return `retry with abx -C ${directory} stop ${escapeOutput(address.name)}`;
    }
  } catch {
    // Unreadable state is reported by the stop failure itself.
  }

  return `workspace ${address.workspaceId}; retry from the owning workspace`;
}
