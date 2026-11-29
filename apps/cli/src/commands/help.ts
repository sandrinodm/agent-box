import type { Command, HelpPage } from './command.ts';

import { AGENT_NAMES, getAgent } from '../agents.ts';
import { commandWords, findCommand } from './command.ts';
import { flag } from './flags.ts';
import {
  AGENT_REFERENCE_DEPRECATION,
  AGENT_REFERENCE_FLAG,
  JSON_OPTION,
  JSON_USAGE,
  printAgentReference,
} from './help-reference.ts';
import { printHelp, printOverview } from './help-render.ts';
import { closestMatch, didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Top-level argument tokens recognized as help requests before command dispatch.
 */
const HELP_FLAGS = new Set(['--help', '-h']);

/**
 * Top-level argument tokens recognized as version requests before command dispatch.
 */
const VERSION_FLAGS = new Set(['--version', '-V']);

/**
 * Command help and machine-readable discovery for the public CLI.
 */
export const helpCommand: Command = {
  /**
   * Command verb registered on the top-level CLI.
   */
  name: 'help',

  /**
   * One-line description shown in `abx --help` and `abx help help`.
   */
  summary: 'Read help for a command or export the CLI reference.',

  /**
   * Invocation synopses for topic help, `--help`, and the JSON reference.
   */
  usage: ['abx help [command [subcommand | subject]]', 'abx <command> --help', JSON_USAGE],

  /**
   * Optional topic words selecting a command, subcommand, or subject page.
   */
  arguments: [
    { name: 'command', description: 'A command, alias or agent name.', optional: true },
    {
      name: 'subcommand | subject',
      description: 'A subcommand, or a subject such as an agent for auth.',
      optional: true,
    },
  ],

  /**
   * Options selecting the JSON command reference (including the deprecated `--agent-mode` alias).
   */
  flags: [
    flag(JSON_OPTION, 'Print the versioned command reference as JSON and exit.'),
    flag(
      AGENT_REFERENCE_FLAG,
      `${AGENT_REFERENCE_DEPRECATION} Same as ${JSON_OPTION}; it only prints the reference.`,
      { hidden: true, deprecated: true },
    ),
  ],

  /**
   * Never requires an interactive TTY; formats for either terminal or pipe.
   */
  terminal: 'never',

  /**
   * Extra notes for `abx help help`; none beyond the shared exit-status summary.
   */
  notes: [],

  /**
   * Example invocations for command, subcommand, subject, and JSON reference help.
   */
  examples: ['abx help shell', 'abx help auth set', 'abx help auth codex', JSON_USAGE],

  /**
   * Prints the JSON reference, the CLI overview, or a specific help topic, returning exit status 0.
   */
  run: (args, { commands }) => {
    if (args.has(JSON_OPTION) || args.has(AGENT_REFERENCE_FLAG)) {
      if (args.positionals.length > 0) {
        throw invalidHelpArguments();
      }

      printAgentReference(commands);
      return 0;
    }

    if (args.positionals.length === 0) {
      printOverview(commands);
      return 0;
    }

    showHelpTopic(commands, args.positionals);
    return 0;
  },
};

/**
 * Whether an argument asks for help.
 */
export const isHelpFlag = (argument: string): boolean => HELP_FLAGS.has(argument);

/**
 * Whether an argument asks for the version.
 */
export const isVersionFlag = (argument: string): boolean => VERSION_FLAGS.has(argument);

/**
 * Handles --agent-mode without opening host state. Throws a usage error for extra arguments.
 */
export function runAgentReference(
  args: ReadonlyArray<string>,
  commands: ReadonlyArray<Command>,
): number {
  if (args.length > 0) {
    throw new UsageError(
      `${AGENT_REFERENCE_FLAG} takes no other arguments. Use ${JSON_USAGE} to print the command reference.`,
    );
  }

  printAgentReference(commands);
  return 0;
}

/**
 * Shows help for a topic such as `["auth", "set"]` or `["auth", "codex"]`. Throws a usage error for
 * an unknown topic.
 */
export function showHelpTopic(
  commands: ReadonlyArray<Command>,
  words: ReadonlyArray<string>,
): void {
  const [verb = '', ...rest] = words;
  const command = requireHelpTopic(commands, verb);
  if (isAgentShortcut(command, verb)) {
    if (rest.length > 0) {
      throw invalidHelpArguments();
    }

    printHelp(describeOrFail(command, verb), verb);
    return;
  }

  const [second, third, ...extra] = rest;
  const sub =
    second === undefined ? undefined : command.subcommands?.find((entry) => entry.name === second);
  if (sub !== undefined) {
    showSubcommandHelp(command, sub, third, extra);
    return;
  }

  if (third !== undefined) {
    throw invalidHelpArguments();
  }

  if (second === undefined) {
    printHelp(command, command.name);
    return;
  }

  if (command.subjectHelp === undefined) {
    const names = command.subcommands?.map((entry) => entry.name) ?? [];
    throw new UsageError(
      `Unknown help topic ${JSON.stringify(`${command.name} ${second}`)}.` +
        didYouMean(second, names) +
        ` Run abx help ${command.name}.`,
    );
  }

  printHelp(describeSubject(command, second), `${command.name} ${second}`);
}

/**
 * Returns true when `verb` resolved to `run` via a built-in agent shortcut such as `abx help
 * codex`.
 */
function isAgentShortcut(command: Command, verb: string): boolean {
  return command.name !== verb && command.name === 'run' && getAgent(verb) !== undefined;
}

/**
 * Renders help for a resolved subcommand, or a subject page under that subcommand when a third word
 * is supplied. Throws a usage error for unexpected trailing words.
 */
function showSubcommandHelp(
  command: Command,
  sub: Command,
  third: string | undefined,
  extra: ReadonlyArray<string>,
): void {
  if (extra.length > 0 || (third !== undefined && sub.subjectHelp === undefined)) {
    throw invalidHelpArguments();
  }

  // A subject page covers every subcommand of that subject, so it is titled by the subject.
  if (third === undefined) {
    printHelp(sub, `${command.name} ${sub.name}`);
  } else {
    printHelp(describeOrFail(sub, third), `${command.name} ${third}`);
  }
}

/**
 * Whether a failure is a `UsageError` rather than a fault in a subject's help hook.
 */
function isUsageError(error: unknown): error is UsageError {
  return error instanceof UsageError;
}

/**
 * Describes a subject, suggesting a subcommand when the word is an unknown subject close to one.
 */
function describeSubject(command: Command, subject: string): HelpPage {
  try {
    return describeOrFail(command, subject);
  } catch (error) {
    const names = command.subcommands?.map((entry) => entry.name) ?? [];
    const near = closestMatch(subject, names);
    if (isUsageError(error) && near !== undefined) {
      throw new UsageError(
        `Unknown help topic ${JSON.stringify(`${command.name} ${subject}`)}. ` +
          `Did you mean ${command.name} ${near}?`,
      );
    }

    throw error;
  }
}

/**
 * Invokes a command's `subjectHelp.describe` hook, throwing a usage error if the command has none.
 */
function describeOrFail(command: Command, subject: string): HelpPage {
  if (command.subjectHelp === undefined) {
    throw invalidHelpArguments();
  }

  return command.subjectHelp.describe(subject);
}

/**
 * Resolves the first help word to a command or throws a `UsageError` with a closest-match hint.
 */
function requireHelpTopic(commands: ReadonlyArray<Command>, topic: string): Command {
  const command = findCommand(commands, topic);
  if (!command) {
    throw new UsageError(
      `Unknown help topic ${JSON.stringify(topic)}.` +
        didYouMean(topic, [...commandWords(commands), ...AGENT_NAMES]) +
        ' Run abx --help to list commands.',
    );
  }

  return command;
}

/**
 * Builds the usage error for malformed `abx help` invocations with extra or unsupported arguments.
 */
function invalidHelpArguments(): UsageError {
  return new UsageError(`Use abx help <command> for command help, or ${JSON_USAGE} for JSON.`);
}
