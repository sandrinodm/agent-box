import type { ExpectedWorkspaceTarget } from '../boxes/expected-workspace.ts';
import type { Host, HostOptions } from '../boxes/host.ts';
import type { Lock } from '../lock.ts';
import type { Platform } from '../platform/requirements.ts';
import type { ReplaceProcess, RunProcess } from '../sessions/handoff.ts';
import type { Flag, ParsedArgs } from './flags.ts';
import type { WizardTty } from './wizard/tty.ts';

import { getAgent } from '../agents.ts';
import { flag } from './flags.ts';
import { UsageError } from './usage-error.ts';

/**
 * Global option that selects this directory's boxes without consulting Git.
 */
export const NO_GIT_FLAG = '--no-git';

/**
 * Global option that runs abx as if it were started in another directory.
 */
export const DIRECTORY_FLAG = '-C';

/**
 * Options accepted before or after any command name.
 */
export const GLOBAL_FLAGS: ReadonlyArray<Flag> = [
  flag(DIRECTORY_FLAG, 'Run as if abx was started in DIR, like git -C.', { value: 'DIR' }),
  flag(
    NO_GIT_FLAG,
    'Ignore Git and use the scratch boxes of the current directory, which start with an empty /work.',
  ),
];

/**
 * Interactive dispatch constraint enforced under the selected box lock.
 */
export type BoxDispatchConstraint =
  | { kind: 'create'; target: ExpectedWorkspaceTarget }
  | { kind: 'remove'; boxId: string }
  | { kind: 'git-action'; target: ExpectedWorkspaceTarget };

/**
 * Host services are available on demand so help and parsing can run without smolvm. `directory` is
 * the absolute directory selected with -C, if any.
 */
export type CommandContext = {
  /**
   * Detected host platform and probe hooks, injected by tests or resolved lazily at runtime.
   */
  platform?: Platform;

  /**
   * Whether `--no-git` was passed to treat the working directory as a scratch workspace.
   */
  scratch?: boolean;

  /**
   * Absolute directory selected with `-C`, or undefined when running in the inherited cwd.
   */
  directory?: string | undefined;

  /**
   * Registered top-level CLI commands available for dispatch and help rendering.
   */
  commands: ReadonlyArray<Command>;

  /**
   * Re-enters CLI dispatch with a synthetic argv array and returns the resulting exit code.
   */
  dispatch: (args: Array<string>, boxConstraint?: BoxDispatchConstraint) => number;

  /**
   * An optional box identity or creation constraint supplied by the caller of this dispatch.
   */
  boxConstraint?: BoxDispatchConstraint | undefined;

  /**
   * Opens the host. Pass `create: false` from a command that only reads state, so a missing home
   * stays missing.
   */
  openHost: (options?: HostOptions) => Host;

  /**
   * Native file-lock implementation used to serialize state and credential mutations.
   */
  lock: Lock;

  /**
   * Replaces the current process image for interactive handoff to a session or guest shell.
   */
  replace: ReplaceProcess;

  /**
   * Runs a one-shot launch to completion and returns its status.
   */
  run?: RunProcess;

  /**
   * Interactive terminal adapter for wizard prompts, or undefined when not running in a TTY.
   */
  terminal?: WizardTty | undefined;
};

/**
 * A positional argument, documented for the JSON reference.
 */
export type Argument = {
  /**
   * Placeholder token shown in usage syntax and help listings, without brackets.
   */
  readonly name: string;

  /**
   * Plain-text explanation of what the argument selects and how omission or errors behave.
   */
  readonly description: string;

  /**
   * Whether the caller may omit this positional argument.
   */
  readonly optional?: boolean;

  /**
   * Whether multiple trailing values may be supplied for this argument.
   */
  readonly repeatable?: boolean;
};

/**
 * The JSON a command prints with --json: a short description and an example-shaped schema.
 */
export type JsonOutput = {
  /**
   * One-line summary of the JSON payload emitted when `--json` is passed.
   */
  readonly description: string;

  /**
   * Representative example object illustrating the serialized JSON structure for the reference.
   */
  readonly shape: unknown;
};

/**
 * Public syntax and explanatory text for a command or a specific help topic.
 */
export type HelpPage = {
  /**
   * Single-line description shown in command listings and at the top of the help page.
   */
  summary: string;

  /**
   * Invocation synopsis lines rendered under the Usage heading.
   */
  usage: ReadonlyArray<string>;

  /**
   * Positional argument definitions rendered in order before the option table.
   */
  arguments?: ReadonlyArray<Argument>;

  /**
   * Command-specific options parsed by `parseArgs` and rendered in help output.
   */
  flags: ReadonlyArray<Flag>;

  /**
   * Additional paragraphs or formatted lines appended after options in help output.
   */
  notes: ReadonlyArray<string>;

  /**
   * Concrete command-line examples rendered at the end of the help page.
   */
  examples: ReadonlyArray<string>;
};

/**
 * When a command needs an interactive terminal: never, always, or unless a stated condition holds,
 * such as `unless a guest command follows --`.
 */
export type TerminalNeed = 'never' | 'always' | `unless ${string}`;

/**
 * A public command or subcommand with its help, option table and handler.
 *
 * - `rest` commands pass the arguments after `--` to the guest.
 * - `terminal` says when the command needs an interactive terminal; dispatch rejects an `always`
 *   command without one with `needs-terminal`.
 * - `startsBox` commands may start a stopped box; `bootsProbeMachine` ones boot a temporary VM.
 * - `subcommands` are selected by the first argument; `run` handles the command without one.
 * - `subjectHelp` focuses help on a subject named in the arguments, such as an agent.
 */
export type Command = HelpPage & {
  name: string;
  aliases?: ReadonlyArray<string>;
  terminal: TerminalNeed;
  startsBox?: boolean;
  bootsProbeMachine?: boolean;
  rest?: boolean;
  json?: JsonOutput;
  subcommands?: ReadonlyArray<Command>;
  subjectHelp?: {
    fromArgs: (args: Array<string>) => string | undefined;
    describe: (subject: string) => HelpPage;
  };
  run: (args: ParsedArgs, context: CommandContext) => number;
};

/**
 * Looks up public commands by name or alias, including the built-in agent shortcuts for run.
 */
export const findCommand = (
  commands: ReadonlyArray<Command>,
  verb: string,
): Command | undefined => {
  const name = getAgent(verb) ? 'run' : verb;
  return commands.find((command) => command.name === name || command.aliases?.includes(name));
};

/**
 * Every word a user can type as a command, including aliases. Agent shortcuts are not included.
 */
export const commandWords = (commands: ReadonlyArray<Command>): Array<string> =>
  commands.flatMap((command) => [command.name, ...(command.aliases ?? [])]);
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Changes the working directory for -C and returns its canonical path. Throws a usage error when
 * the path is not a directory.
 */
export function enterDirectory(directory: string): string {
  const absolute = resolve(directory);
  if (!statSync(absolute, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`${DIRECTORY_FLAG} ${JSON.stringify(directory)} is not a directory.`);
  }

  const canonical = realpathSync(absolute);
  process.chdir(canonical);
  return canonical;
}
