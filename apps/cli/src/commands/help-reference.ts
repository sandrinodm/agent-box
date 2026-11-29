import type { Argument, Command, JsonOutput, TerminalNeed } from './command.ts';
import type { Flag } from './flags.ts';

import packageJson from '../../package.json' with { type: 'json' };
import { AGENT_NAMES, authModeStatus, availableAuthAccess, getAgent } from '../agents.ts';
import { ERROR_CODES } from '../output/cli-error.ts';
import { GLOBAL_FLAGS } from './command.ts';
import { flag } from './flags.ts';
import { EXIT_FAILURE, EXIT_LAUNCH_FAILURE, EXIT_SUCCESS, EXIT_USAGE } from './usage-error.ts';

/**
 * One-line product description printed in the CLI overview and JSON reference.
 */
export const DESCRIPTION = 'Run coding agents and shells in isolated development boxes.';

/**
 * Prose explaining implicit box selection and workspace scoping in the JSON reference.
 */
const BOX_SELECTION =
  'Use an explicit box name in automation. Without one, a launch reopens the only box in the ' +
  'current scope, fails and lists the names when several exist, or creates a box when none ' +
  'exist. ' +
  'Other commands fail when the scope has no box. Git boxes share a repository scope. Scratch ' +
  'boxes belong to the exact current directory and start with an empty /work. Use -C DIR to ' +
  'address the boxes of another directory. A folder keeps its boxes through a workspace marker ' +
  'when it moves; abx workspace shows it, and abx workspace link or new changes it.';

/**
 * Schema version embedded in `abx help --json` output for automated callers.
 */
const SCHEMA_VERSION = 5;

/**
 * Flag selecting machine-readable JSON output for `abx help`.
 */
export const JSON_OPTION = '--json';

/**
 * Canonical command line for printing the JSON CLI reference, reused in hints and error messages.
 */
export const JSON_USAGE = `abx help ${JSON_OPTION}`;

/**
 * The CLI version, embedded from apps/cli/package.json at build time.
 */
export const VERSION = packageJson.version;

/**
 * A top-level shortcut for the versioned command reference.
 */
export const AGENT_REFERENCE_FLAG = '--agent-mode';

/**
 * The notice on the deprecated --agent-mode option.
 */
export const AGENT_REFERENCE_DEPRECATION = `Deprecated: use ${JSON_USAGE}.`;

/**
 * Exit statuses shared by every command, for help and the JSON reference.
 */
export const EXIT_CODES = [
  { code: EXIT_SUCCESS, meaning: 'Success.' },
  { code: EXIT_FAILURE, meaning: 'The command failed.' },
  { code: EXIT_USAGE, meaning: 'Usage error: unknown command, option or argument.' },
  {
    code: EXIT_LAUNCH_FAILURE,
    meaning:
      'A one-shot run or shell (a guest command after --, --no-tty, or no terminal) failed in ' +
      'abx itself, including usage errors. Otherwise a one-shot launch exits with the status of ' +
      'the guest command, or 128 plus the signal number when it was killed. Linux host policy ' +
      'also returns 125 when it refuses an operational command before execution.',
  },
] as const;

/**
 * How a failure is reported when JSON was requested.
 */
const ERROR_ENVELOPE =
  'When --json is among the arguments before --, or ABX_JSON=1 is set, a failure leaves stdout ' +
  'empty and writes {"error":{"code","message","hint","retryable"}} as the last line of stderr. ' +
  'code is one of errors[].code; hint is null when none is known; retryable means running the ' +
  'same command again may succeed.';

/**
 * Options recognized before the command name besides the global options.
 */
export const TOP_LEVEL_FLAGS: ReadonlyArray<Flag> = [
  flag('--help', 'Show help.', { short: '-h' }),
  flag('--version', 'Print the abx version and exit.', { short: '-V' }),
  flag(
    AGENT_REFERENCE_FLAG,
    `${AGENT_REFERENCE_DEPRECATION} Prints the JSON command reference and exits. ` +
      'It does not change how other commands behave.',
    { hidden: true, deprecated: true },
  ),
];

/**
 * Serializes the versioned CLI, error, environment, and agent reference as pretty-printed JSON to
 * stdout.
 */
export function printAgentReference(commands: ReadonlyArray<Command>): void {
  const agents = AGENT_NAMES.map((name) => {
    const modes = getAgent(name)?.authModes ?? [];
    const auth = modes.map((mode) => ({
      provider: mode.provider,
      mode: mode.mode,
      status: authModeStatus(mode),
      description: mode.detail,
      access: availableAuthAccess(mode),
    }));
    return { name, auth };
  });
  const reference = {
    schemaVersion: SCHEMA_VERSION,
    name: 'abx',
    version: VERSION,
    description: DESCRIPTION,
    boxSelection: BOX_SELECTION,
    globalOptions: [...GLOBAL_FLAGS, ...TOP_LEVEL_FLAGS].map(referenceFlag),
    exitCodes: EXIT_CODES,
    output: {
      streams:
        'Results and JSON go to stdout. Diagnostics, progress and errors go to stderr. ' +
        'Errors start with "abx: " when stderr is not a terminal.',
      errors: ERROR_ENVELOPE,
    },
    errors: ERROR_CODES,
    environment: [
      {
        name: 'ABX_HOME',
        description:
          'Absolute directory for host state. Defaults to ~/.abx. Boxes live under ' +
          'workspaces/, one directory per workspace; see abx workspace.',
      },
      { name: 'ABX_SMOLVM', description: 'Absolute path to the smolvm executable.' },
      { name: 'ABX_SMOLVM_STATE_DIR', description: 'Absolute directory for smolvm machine state.' },
      {
        name: 'ABX_JSON',
        description:
          'Set to 1 to report failures as the JSON error envelope even without --json. Results ' +
          'on stdout are unchanged.',
      },
      { name: 'NO_COLOR', description: 'Disable colors on terminals.' },
    ],
    commands: commands.map((command) => referenceCommand(command)),
    agents,
  };
  console.log(JSON.stringify(reference, null, 2));
}

/**
 * Serialized command descriptor emitted in `abx help --json`, recursive over subcommands.
 */
type ReferenceCommand = {
  /**
   * Canonical command or subcommand verb.
   */
  readonly name: string;

  /**
   * Space-separated invocation path from the top-level command down to this subcommand.
   */
  readonly path: string;

  /**
   * Alternative names accepted in place of `name`.
   */
  readonly aliases: ReadonlyArray<string>;

  /**
   * Single-line command description.
   */
  readonly summary: string;

  /**
   * Invocation synopsis strings for the command.
   */
  readonly usage: ReadonlyArray<string>;

  /**
   * Positional argument descriptors in order.
   */
  readonly arguments: ReadonlyArray<ReturnType<typeof referenceArgument>>;

  /**
   * Flag descriptors accepted by this command.
   */
  readonly options: ReadonlyArray<ReturnType<typeof referenceFlag>>;

  /**
   * Whether trailing arguments after `--` are forwarded to the guest.
   */
  readonly acceptsGuestArguments: boolean;

  /**
   * Interactive terminal requirement (`never`, `always`, or `unless ...`).
   */
  readonly terminal: TerminalNeed;

  /**
   * Whether the command may start a stopped box.
   */
  readonly startsBox: boolean;

  /**
   * Whether the command boots a temporary probe VM.
   */
  readonly bootsProbeMachine: boolean;

  /**
   * JSON output contract when `--json` is supported, or `null` otherwise.
   */
  readonly json: JsonOutput | null;

  /**
   * Explanatory notes shown on the command's help page.
   */
  readonly notes: ReadonlyArray<string>;

  /**
   * Example invocations shown on the command's help page.
   */
  readonly examples: ReadonlyArray<string>;

  /**
   * Nested subcommand reference entries in registration order.
   */
  readonly subcommands: ReadonlyArray<ReferenceCommand>;
};

/**
 * Converts a command definition and optional parent path into its JSON reference object.
 */
function referenceCommand(command: Command, parent?: string): ReferenceCommand {
  const path = parent === undefined ? command.name : `${parent} ${command.name}`;
  return {
    name: command.name,
    path,
    aliases: command.aliases ?? [],
    summary: command.summary,
    usage: command.usage,
    arguments: (command.arguments ?? []).map(referenceArgument),
    options: command.flags.map(referenceFlag),
    acceptsGuestArguments: command.rest ?? false,
    terminal: command.terminal,
    startsBox: command.startsBox ?? false,
    bootsProbeMachine: command.bootsProbeMachine ?? false,
    json: command.json ?? null,
    notes: command.notes,
    examples: command.examples,
    subcommands: (command.subcommands ?? []).map((sub) => referenceCommand(sub, path)),
  };
}

/**
 * Converts a positional argument definition into its normalized JSON reference entry.
 */
function referenceArgument(argument: Argument) {
  return {
    name: argument.name,
    description: argument.description,
    optional: argument.optional ?? false,
    repeatable: argument.repeatable ?? false,
  };
}

/**
 * Converts a flag definition into its normalized JSON reference entry with explicit nulls for
 * absent fields.
 */
function referenceFlag(option: Flag) {
  return {
    name: option.name,
    short: option.short ?? null,
    value: option.value ?? null,
    choices: option.choices ?? null,
    default: option.default ?? null,
    repeatable: option.repeatable ?? false,
    appliesAt: option.appliesAt ?? null,
    hidden: option.hidden ?? false,
    deprecated: option.deprecated ?? false,
    description: option.description,
  };
}
