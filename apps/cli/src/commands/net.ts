import { isatty } from 'node:tty';

import type { Command } from './command.ts';

import { inspectBox } from '../boxes/machine.ts';
import { requireBox } from '../boxes/state.ts';
import { beginActivity, endActivity, step } from '../output/progress.ts';
import { theme } from '../output/style.ts';
import { foot, terminalPage } from '../output/terminal.ts';
import { BOX_ARGUMENT, parseBoxName, withSelectedBox } from './box-selection.ts';
import { JSON_FLAG, printJson } from './json-output.ts';

/**
 * Shows the recorded network configuration after checking the managed machine.
 */
export const netCommand: Command = {
  /**
   * Command verb invoked as `abx net`.
   */
  name: 'net',

  /**
   * One-line description rendered in command listings and `abx help net`.
   */
  summary: 'Show the network policy and allowed hosts.',

  /**
   * Invocation synopsis accepting an optional box name and `--json`.
   */
  usage: ['abx net [box] [--json]'],

  /**
   * Optional box selector; defaults to the sole box in the current workspace.
   */
  arguments: [BOX_ARGUMENT],

  /**
   * Supported command flags; only `--json` is accepted beyond global options.
   */
  flags: [JSON_FLAG],

  /**
   * Never requires an interactive TTY; adapts output format when stdout is a terminal.
   */
  terminal: 'never',

  /**
   * Schema metadata for `abx net --json`, emitting the verified policy and host allowlist.
   */
  json: {
    description: 'The verified network policy of one box.',
    shape: { box: 'string', mode: 'off | restricted', hosts: ['string'] },
  },

  /**
   * Usage notes covering workspace resolution, immutability, and non-TTY output format.
   */
  notes: [
    'Run from the checkout or scratch directory that owns the box, or pass -C DIR. ' +
      'Network settings are fixed when the box is created.',
    'Without --json and without a terminal, prints the mode followed by the allowed hosts on ' +
      'one line.',
  ],

  /**
   * Example invocations shown at the bottom of `abx help net`.
   */
  examples: ['abx net fix-auth', 'abx net fix-auth --json'],

  /**
   * Inspects the selected box's managed machine and prints its network policy as JSON, a terminal
   * summary, or a single space-separated line.
   */
  run: (args, context) => {
    const name = parseBoxName('net', args);
    withSelectedBox(context, { name }, (ctx, selected) => {
      const saved = requireBox(ctx.home, ctx.workspaceId, selected);
      beginActivity('Network', selected);
      step('Read the network policy', { transient: true });
      const { box } = inspectBox(ctx.backend, saved);
      endActivity(undefined, { ifShown: true });
      const { mode, hosts } = box.network;
      if (args.has(JSON_FLAG.name)) {
        printJson({ box: selected, mode, hosts });
      } else if (isatty(1)) {
        console.log(terminalPage('Network · ' + selected));
        if (hosts.length) {
          console.log(theme.branch + 'Policy  ' + mode);
          console.log(foot('Allowed hosts  ' + hosts.join(', ')));
        } else {
          console.log(foot('Policy  ' + mode));
        }
      } else {
        console.log([mode, ...hosts].join(' '));
      }
    });
    return 0;
  },
};
