import type { Command } from './command.ts';

import { launchBox } from '../boxes/launch.ts';
import {
  LAUNCH_BOX_ARGUMENT,
  LAUNCH_NOTES,
  LAUNCH_OPTIONS,
  parseLaunchOptions,
  SHELL_LAUNCH_OPTIONS,
} from './launch-options.ts';

/**
 * Opens an interactive shell or passes a one-shot guest command through verbatim.
 */
export const shellCommand: Command = {
  /**
   * Command verb invoked as `abx shell`.
   */
  name: 'shell',

  /**
   * One-line description rendered in command listings and `abx help shell`.
   */
  summary: 'Open a guest shell or run one command.',

  /**
   * Invocation synopsis accepting an optional box name, launch options, and a guest command after
   * `--`.
   */
  usage: ['abx shell [box] [options] [-- command [args...]]'],

  /**
   * Optional box name argument; defaults to the workspace's sole or newly created box.
   */
  arguments: [LAUNCH_BOX_ARGUMENT],

  /**
   * Shared box-launch flags combined with shell-specific TTY options.
   */
  flags: [...LAUNCH_OPTIONS, ...SHELL_LAUNCH_OPTIONS],

  /**
   * Requires an interactive terminal unless a one-shot guest command is passed after `--`.
   */
  terminal: 'unless a guest command follows --',

  /**
   * A launch starts or creates its box.
   */
  startsBox: true,

  /**
   * Forwards all arguments after `--` verbatim as the guest command vector.
   */
  rest: true,

  /**
   * Launch notes plus the terminal requirement for interactive shells.
   */
  notes: [
    ...LAUNCH_NOTES,
    'An interactive shell needs a terminal. Without one, or with --no-tty, supply a command ' +
      'after --.',
  ],

  /**
   * Example invocations for interactive and one-shot shell runs.
   */
  examples: ['abx shell fix-auth', 'abx shell fix-auth --no-create -- git status --short'],

  /**
   * Parses shell launch flags and hands off to `launchBox` to start or attach to the guest.
   */
  run: (args, context) => {
    const options = parseLaunchOptions('shell', args, args.positionals, context.commands);
    return launchBox(context, { ...options, scratch: context.scratch });
  },
};
