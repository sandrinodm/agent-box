import type { Command } from '../command.ts';

import { unexpectedArgument } from '../flags.ts';
import { UsageError } from '../usage-error.ts';
import { runAuthConnectors } from './configure.ts';
import { resolveAuthAgent } from './subject.ts';

/**
 * Accepted values of the `on|off` argument of `abx auth connectors`.
 */
const CONNECTOR_STATES: ReadonlySet<string> = new Set(['on', 'off']);

/**
 * Implements `abx auth connectors` to turn an agent's account connectors on or off for new boxes.
 */
export const connectorsCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'connectors',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: "Turn an agent's account connectors (claude.ai connectors) on or off for new boxes.",

  /**
   * Synopsis line for the connectors setting.
   */
  usage: ['abx auth connectors <agent> on|off'],

  /**
   * Required agent name and the new state.
   */
  arguments: [
    { name: 'agent', description: 'An agent that offers account connectors, such as claude.' },
    { name: 'on|off', description: 'Whether new boxes load the account connectors.' },
  ],

  /**
   * Accepts no command-specific options.
   */
  flags: [],

  /**
   * Runs non-interactively without reading from stdin.
   */
  terminal: 'never',

  /**
   * Explains which logins can use connectors and how boxes override the setting.
   */
  notes: [
    'Connectors act with the permissions of the signed-in account, so they are off by default.',
    'Only claude anthropic/login can load them; setup-token tokens and API keys lack the scope.',
    'A box records the setting when it is created. Override it with --connectors or ' +
      '--no-connectors on the launch that creates the box.',
  ],

  /**
   * Representative invocations displayed in `abx help auth connectors`.
   */
  examples: ['abx auth connectors claude on', 'abx auth connectors claude off'],

  /**
   * Saves the setting under the config lock.
   */
  run: (args, context) => {
    const [name, state, extra] = args.positionals;
    if (name === undefined || state === undefined || !CONNECTOR_STATES.has(state)) {
      throw new UsageError('Choose an agent and a state: abx auth connectors <agent> on|off.');
    }

    if (extra !== undefined) {
      throw unexpectedArgument('auth connectors', extra);
    }

    runAuthConnectors(resolveAuthAgent(name, 'connectors'), state === 'on', context.lock);
    return 0;
  },
};
