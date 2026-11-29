import type { Command } from '../command.ts';

import { reviewBox } from '../../boxes/landing.ts';
import { beginActivity, endActivity, step } from '../../output/progress.ts';
import { BOX_ARGUMENT, parseBoxName, withSelectedGitBox } from '../box-selection.ts';
import { flag } from '../flags.ts';
import { JSON_FLAG } from '../json-output.ts';
import { DEFAULT_LANDING_NOTE, LANDING_OPTIONS, parseLandingMode } from '../landing-options.ts';
import { UsageError } from '../usage-error.ts';
import { assertReviewOutputsOpen, printGitReview, printReviewJson } from './output.ts';

/**
 * Flag that switches `abx diff` from a full patch to a diffstat summary and enables `--json`.
 */
const STAT = '--stat';

/**
 * Reviews guest work for a landing mode and records the review after output succeeds.
 */
export const diffCommand: Command = {
  /**
   * Command verb invoked as `abx diff`.
   */
  name: 'diff',

  /**
   * One-line description rendered in command listings and `abx help diff`.
   */
  summary: 'Review guest commits before landing them.',

  /**
   * Invocation synopsis for full patch, diffstat, JSON, and landing-mode reviews.
   */
  usage: ['abx diff [box] [--stat [--json]] [--merge | --squash]'],

  /**
   * Optional box name argument; defaults to the sole box in the current Git workspace.
   */
  arguments: [BOX_ARGUMENT],

  /**
   * Diffstat, landing-mode, and JSON output flags accepted by `abx diff`.
   */
  flags: [
    flag(STAT, 'Show a diffstat in place of the patch.'),
    ...LANDING_OPTIONS,
    flag(JSON_FLAG.name, `With ${STAT}, print the diffstat as JSON on stdout.`),
  ],

  /**
   * Review output is non-interactive and never requires a TTY.
   */
  terminal: 'never',

  /**
   * Reviewing reads the guest task branch, so a stopped box is started.
   */
  startsBox: true,

  /**
   * The diffstat that diff --stat --json prints.
   */
  json: {
    description:
      `Only with ${STAT}. "commits" counts the guest commits under review and "files" the lines ` +
      'added and removed per file (null for a binary file). "reviewRecorded" is true: the ' +
      'review is recorded for abx land once the document is written, and abx exits non-zero ' +
      'if recording fails.',
    shape: {
      box: 'string',
      mode: 'fast-forward | merge | squash',
      commits: 'number',
      files: [{ path: 'string', added: 'number | null', removed: 'number | null' }],
      reviewRecorded: 'boolean',
    },
  },

  /**
   * Help notes explaining workspace scoping, landing modes, and stdout/stderr separation.
   */
  notes: [
    'Run from the checkout that owns the box, or pass -C DIR. Finish reading the review before ' +
      'running land. ' +
      DEFAULT_LANDING_NOTE,
    'The patch goes to stdout and the review summary to stderr. Works in Git checkouts only ' +
      '(not-git otherwise).',
  ],

  /**
   * Example invocations shown at the end of `abx help diff`.
   */
  examples: ['abx diff fix-auth --stat', 'abx diff fix-auth --stat --json'],

  /**
   * Validates flags and output descriptors, reads the guest task branch, prints the review, and
   * records landing authorization only after output completes.
   */
  run: (args, context) => {
    const name = parseBoxName('diff', args);
    const mode = parseLandingMode(args);
    const stat = args.has(STAT);
    const json = args.has(JSON_FLAG.name);
    if (json && !stat) {
      throw new UsageError(`${JSON_FLAG.name} needs ${STAT}: abx diff [box] ${STAT} --json.`);
    }

    assertReviewOutputsOpen();

    withSelectedGitBox(context, { name, verb: 'diff' }, (ctx, selected) => {
      beginActivity('Diff', selected);
      step(`Read the task branch of ${selected}`, { transient: true });
      reviewBox(ctx, selected, {
        mode,
        present: (review) => {
          endActivity(undefined, { ifShown: true });
          if (json) {
            printReviewJson(selected, review);
          } else {
            printGitReview(review, stat);
          }
        },
      });
    });
    return 0;
  },
};
