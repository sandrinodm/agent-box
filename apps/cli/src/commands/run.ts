import type { Command, HelpPage } from './command.ts';

import { AGENT_NAMES, getAgent, requireAgent } from '../agents.ts';
import { launchBox } from '../boxes/launch.ts';
import {
  AGENT_LAUNCH_OPTIONS,
  LAUNCH_BOX_ARGUMENT,
  LAUNCH_NOTES,
  LAUNCH_OPTIONS,
  parseLaunchOptions,
} from './launch-options.ts';
import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Launches or reattaches a built-in coding agent, including its top-level shortcuts.
 */
export const runCommand: Command = {
  /**
   * Command verb invoked directly as `abx run` or via built-in agent name shortcuts.
   */
  name: 'run',

  /**
   * One-line description rendered in command listings and `abx help run`.
   */
  summary: 'Launch a coding agent in a box.',

  /**
   * Invocation synopses covering both the top-level agent shortcut and explicit `abx run`.
   */
  usage: [
    'abx <agent> [box] [options] [-- args...]',
    'abx run <agent> [box] [options] [-- args...]',
  ],

  /**
   * Required built-in agent identifier followed by the optional target box name.
   */
  arguments: [
    { name: 'agent', description: `One of ${AGENT_NAMES.join(', ')}.` },
    LAUNCH_BOX_ARGUMENT,
  ],

  /**
   * Combined box-launch and agent-specific options accepted before `--`.
   */
  flags: [...LAUNCH_OPTIONS, ...AGENT_LAUNCH_OPTIONS],

  /**
   * Terminal checks are deferred to `launchBox`, which allows headless runs with `--no-tty`.
   */
  terminal: 'never',

  /**
   * A launch starts or creates its box.
   */
  startsBox: true,

  /**
   * Forwards arguments after `--` directly to the launched agent inside the guest.
   */
  rest: true,

  /**
   * Shared launch notes plus headless invocation guidance for scripts and agents.
   */
  notes: [...LAUNCH_NOTES, headlessNote('claude', '-p "<task>"')],

  /**
   * Example interactive, multi-agent, and headless invocations for `abx help run`.
   */
  examples: [
    'abx codex fix-auth',
    'abx claude review --agents codex',
    'abx claude fix-auth --no-create --no-tty -- -p "fix the failing test"',
  ],

  /**
   * Renders agent-specific help pages when invoked as `abx help <agent>` or `abx <agent> --help`.
   */
  subjectHelp: {
    fromArgs: ([name]) => name,
    describe: describeAgentLaunch,
  },

  /**
   * Resolves the requested built-in agent, parses launch options, and delegates to `launchBox`.
   * Throws UsageError when the agent name is missing or unrecognized.
   */
  run: (args, context) => {
    const [name, ...positionals] = args.positionals;
    if (!name) {
      throw new UsageError(`Choose a built-in agent: ${AGENT_NAMES.join(', ')}. See abx help run.`);
    }

    const agent = getAgent(name);
    if (agent === undefined) {
      throw new UsageError(
        `Unknown agent ${JSON.stringify(name)}.` +
          didYouMean(name, AGENT_NAMES) +
          ` Choose from ${AGENT_NAMES.join(', ')}.`,
      );
    }

    const options = parseLaunchOptions('run', args, positionals, context.commands);
    const createTarget =
      context.boxConstraint?.kind === 'create' ? context.boxConstraint.target : undefined;
    return launchBox(context, { ...options, scratch: context.scratch, createTarget }, agent);
  },
};

/**
 * The note that shows an agent or script how to run the agent without a terminal.
 */
function headlessNote(agent: string, task: string): string {
  return (
    `Headless form for an agent or script: abx ${agent} <box> --no-create --no-tty -- ${task}. ` +
    "Exit 125 means abx failed; otherwise the status is the agent's."
  );
}

/**
 * Builds the agent-specific help page for `abx help <agent>`, reusing `runCommand` flags and
 * omitting the leading `agent` positional argument. Throws if `name` is not a built-in agent.
 */
function describeAgentLaunch(name: string): HelpPage {
  const agent = requireAgent(name);
  const { id } = agent;
  const headless = id === 'claude' ? '-p "fix the failing test"' : '--version';
  return {
    summary: `Launch ${id} in a box.`,
    usage: [`abx ${id} [box] [options] [-- args...]`, `abx run ${id} [box] [options] [-- args...]`],
    arguments: runCommand.arguments?.slice(1) ?? [],
    flags: runCommand.flags,
    notes: [
      ...LAUNCH_NOTES,
      headlessNote(id, id === 'claude' ? '-p "<task>"' : '<agent arguments>'),
      `Inspect credentials with abx auth status ${id}.`,
    ],
    examples: [`abx ${id} fix-auth`, `abx ${id} fix-auth --no-create --no-tty -- ${headless}`],
  };
}
