import { GitError } from '@agent-box/git';

import type { LandOutcome } from '../boxes/landing.ts';
import type { Command } from './command.ts';

import { landBox } from '../boxes/landing.ts';
import { CliError } from '../output/cli-error.ts';
import { beginActivity, endActivity, step } from '../output/progress.ts';
import { printResult } from '../output/terminal.ts';
import { BOX_ARGUMENT, parseBoxName, withSelectedGitBox } from './box-selection.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { DEFAULT_LANDING_NOTE, LANDING_OPTIONS, parseLandingMode } from './landing-options.ts';

/**
 * Flag acknowledging reviewed changes to execution-sensitive paths such as hooks and CI workflows.
 */
const ALLOW_EXECUTABLE = '--allow-executable';

/**
 * Applies a review-bound result under both the box and checkout locks.
 */
export const landCommand: Command = {
  /**
   * Command verb registered on the top-level CLI.
   */
  name: 'land',

  /**
   * One-line description shown in `abx --help` and `abx help land`.
   */
  summary: 'Apply reviewed work to the host checkout.',

  /**
   * Invocation synopsis rendered under Usage.
   */
  usage: [`abx land [box] [--merge | --squash] [${ALLOW_EXECUTABLE}] [--json]`],

  /**
   * Optional box selector; falls back to the sole box in the current Git workspace.
   */
  arguments: [BOX_ARGUMENT],

  /**
   * Landing mode, executable-path confirmation, and JSON output flags.
   */
  flags: [
    ...LANDING_OPTIONS,
    flag(
      ALLOW_EXECUTABLE,
      'Accept reviewed changes to execution-sensitive paths, such as Git hooks, CI workflows ' +
        'and executable files. Without it, land refuses and lists them.',
    ),
    JSON_FLAG,
  ],

  /**
   * Never requires an interactive TTY; safe for non-interactive and `--json` callers.
   */
  terminal: 'never',

  /**
   * Landing reads the guest task branch, so a stopped box is started.
   */
  startsBox: true,

  /**
   * The result of land --json.
   */
  json: {
    description:
      '"result" is "already-landed" when the guest tip and checkout still match the result ' +
      'applied in the requested mode. "head" is the checkout HEAD afterwards, "landed" the guest ' +
      'commit recorded as landed, and "staged" is true when this invocation stages a squash.',
    shape: {
      box: 'string',
      mode: 'fast-forward | merge | squash',
      result: 'landed | already-landed',
      head: 'string',
      landed: 'string',
      staged: 'boolean',
    },
  },

  /**
   * Review prerequisites and idempotency notes shown in help output.
   */
  notes: [
    'Run diff in the same checkout with the same landing mode first. ' +
      'Repeat the review if either branch moves. ' +
      DEFAULT_LANDING_NOTE,
    'Repeating a landing reports already-landed while the guest tip, checkout, mode, ' +
      'and applied result still match. Run diff again to target a different checkout or branch. ' +
      'Works in Git checkouts only (not-git otherwise).',
  ],

  /**
   * Typical diff-then-land sequence shown in help output.
   */
  examples: ['abx diff fix-auth --squash', 'abx land fix-auth --squash'],

  /**
   * Resolves the target Git box, applies the reviewed landing, and prints text or JSON output.
   */
  run: (args, context) => {
    const name = parseBoxName('land', args);
    const mode = parseLandingMode(args);
    const allowExecutablePaths = args.has(ALLOW_EXECUTABLE);
    const json = args.has(JSON_FLAG.name);

    withSelectedGitBox(context, { name, verb: 'land' }, (ctx, selected) => {
      beginActivity('Land', selected);
      step(`Open ${selected}`, { transient: true });
      const expectedRef =
        context.boxConstraint?.kind === 'git-action' ? ctx.repo.branch : undefined;
      const outcome = landWithHint(() =>
        landBox(ctx, selected, { mode, allowExecutablePaths, expectedRef }),
      );
      const staged = mode === 'squash' && outcome.result === 'landed';
      if (json) {
        endActivity(undefined, { ifShown: true });
        printJson({ box: selected, mode, ...outcome, staged });
      } else {
        printResult('Land · ' + selected, landedMessage(outcome, staged));
      }
    });
    return 0;
  },
};

/**
 * The human result of a landing.
 */
function landedMessage(outcome: LandOutcome, staged: boolean): string {
  if (outcome.result === 'already-landed') {
    return `Already landed ${outcome.landed} in this checkout.`;
  }

  return staged
    ? 'Staged the reviewed squash. Commit the staged changes when ready.'
    : `Landed ${outcome.head}.`;
}

/**
 * Runs a landing and, when it refuses execution-sensitive paths, names the flag that accepts them
 * and keeps the failure's code. Other failures pass through unchanged.
 */
export function landWithHint<T>(land: () => T): T {
  try {
    return land();
  } catch (error) {
    if (error instanceof GitError && error.code === 'executable-paths-unconfirmed') {
      const header = 'Review these host or CI executable paths, then rerun abx land with ';
      throw new CliError(error.code, `${header}${ALLOW_EXECUTABLE}:\n${error.paths.join('\n')}`);
    }

    throw error;
  }
}
