import type { BackendProbe, Smolvm } from '@agent-box/smolvm';

import { hostTarget } from '@agent-box/host-platform';
import { isatty } from 'node:tty';

import type { BoxDispatchConstraint, Command, CommandContext } from './commands/command.ts';
import type { Flag } from './commands/flags.ts';
import type { WizardTty } from './commands/wizard/tty.ts';
import type { Lock } from './lock.ts';
import type { CliErrorOptions } from './output/cli-error.ts';
import type { Ticker } from './output/progress.ts';
import type { Platform } from './platform/requirements.ts';
import type { ReplaceProcess, RunProcess } from './sessions/handoff.ts';

import { AGENT_NAMES, getAgent } from './agents.ts';
import { openSmolvm, traceBackendProbe } from './boxes/backend.ts';
import { runRenewalWorker } from './boxes/credentials/renewal.ts';
import {
  commandWords,
  DIRECTORY_FLAG,
  enterDirectory,
  findCommand,
  GLOBAL_FLAGS,
  NO_GIT_FLAG,
} from './commands/command.ts';
import { parseArgs, takesValue } from './commands/flags.ts';
import { AGENT_REFERENCE_FLAG, TOP_LEVEL_FLAGS, VERSION } from './commands/help-reference.ts';
import { printOverview } from './commands/help-render.ts';
import * as help from './commands/help.ts';
import { COMMANDS } from './commands/registry.ts';
import { didYouMean } from './commands/suggest.ts';
import { EXIT_LAUNCH_FAILURE, UsageError } from './commands/usage-error.ts';
import { checkHome, openHome } from './home.ts';
import { CliError } from './output/cli-error.ts';
import { recordDiagnostic } from './output/diagnostics.ts';
import { endActivity, failActivity, installTicker } from './output/progress.ts';
import { requireCommandTools, usesVm } from './platform/command-requirements.ts';
import { currentPlatform } from './platform/requirements.ts';
import { runAndWait, spawnAndWait } from './sessions/handoff.ts';

/**
 * Internal subcommand invoked by detached credential renewal workers.
 */
const RENEWAL_COMMAND = '_renew-box';

/**
 * Positional argument count required by `_renew-box`.
 */
const RENEWAL_ARGUMENTS = 3;

/**
 * Argument separator ending host options and starting guest arguments.
 */
const SEPARATOR = '--';

/**
 * The descriptor a command that always needs a terminal reads from.
 */
const STDIN = 0;

/**
 * The descriptor interactive output writes to.
 */
const STDOUT = 1;

/**
 * Native host capabilities injected by the compiled binary or test harnesses.
 */
type Native = {
  /**
   * Spawns a detached background credential renewal worker.
   */
  spawnWorker: (args: string, env: string) => number;

  /**
   * Replaces the current process image via `execve` for interactive session handoff.
   */
  replace: ReplaceProcess;

  /**
   * Runs a one-shot command as a child and waits for it, relaying termination signals.
   */
  spawnWait?: ReplaceProcess;

  /**
   * Advisory file locking primitives backed by host `flock`.
   */
  lock: Lock;

  /**
   * Alternate-screen terminal driver used by the wizard and interactive TUI.
   */
  terminal?: WizardTty;

  /**
   * Native background progress spinner thread for interactive stderr.
   */
  ticker?: Ticker;

  /**
   * Enables logging in the state home after the host gate admits operations.
   */
  startDiagnostics?: () => void;
};

/**
 * Top-level global options split off before the command name.
 */
type Leading = {
  /**
   * Global options forwarded to the resolved command's parser (`-C`, `--no-git`).
   */
  globals: Array<string>;

  /**
   * Whether a leading help flag (`-h` / `--help`) was given.
   */
  help: boolean;

  /**
   * Whether a leading version flag (`-V` / `--version`) was given.
   */
  version: boolean;

  /**
   * Whether the machine-readable agent reference flag was requested.
   */
  reference: boolean;

  /**
   * Remaining arguments beginning with the command verb, if any.
   */
  rest: Array<string>;
};

/**
 * Resolved command or subcommand ready for flag parsing and execution.
 */
type Target = {
  /**
   * Selected command definition.
   */
  command: Command;

  /**
   * Space-separated command path used in help and diagnostics.
   */
  path: string;

  /**
   * Command-specific arguments after removing any matched subcommand name.
   */
  args: Array<string>;
};

/**
 * Host platform and any confirmation attached to an internal command invocation.
 */
type DispatchOptions = {
  /**
   * Native host policy and dependency probes for this invocation.
   */
  platform: Platform;

  /**
   * Confirmation passed by the caller of an internal dispatch, when present.
   */
  boxConstraint?: BoxDispatchConstraint | undefined;
};

/**
 * Dispatches host arguments without opening a host until a handler needs it.
 */
export const runCli = (
  args: Array<string>,
  native: Native,
  platform = currentPlatform(),
): number => {
  if (platform.host.support !== 'refuse') {
    native.startDiagnostics?.();
  }

  installTicker(native.ticker);
  const status = dispatch(args, native, { platform });
  endActivity();
  return status;
};

/**
 * Wraps backend probing per dispatch: memoized within one command, un-memoized for long-lived
 * `tui`.
 */
const platformForCommand = (platform: Platform, commandPath: string): Platform => {
  let probe: BackendProbe | undefined;
  const backend: Platform['probes']['backend'] =
    commandPath === 'tui'
      ? (target) => traceBackendProbe(() => platform.probes.backend(target))
      : (target) => (probe ??= traceBackendProbe(() => platform.probes.backend(target)));
  return { ...platform, probes: { ...platform.probes, backend } };
};

/**
 * Runs a nested command with a fresh probe scope and ensures any open progress spinner stops.
 */
const nestedDispatch =
  (native: Native, platform: Platform): CommandContext['dispatch'] =>
  (nested, boxConstraint) => {
    try {
      return dispatch(nested, native, { platform, boxConstraint });
    } catch (error) {
      failActivity();
      throw error;
    } finally {
      endActivity(undefined, { ifShown: true });
    }
  };

/**
 * Refuses execution when the current host platform is unsupported.
 */
const enforceHost = (platform: Platform): void => {
  const { host } = platform;
  if (host.support === 'refuse') {
    const options: CliErrorOptions = host.os === 'linux' ? { exitCode: EXIT_LAUNCH_FAILURE } : {};
    throw new CliError('host-unsupported', host.warning, options);
  }
};

/**
 * Routes top-level flags, bare TUI/help invocation, internal workers, and named CLI commands.
 */
const dispatch = (args: Array<string>, native: Native, options: DispatchOptions): number => {
  const { platform } = options;
  if (args[0] === RENEWAL_COMMAND) {
    recordDiagnostic({ event: 'command', command: RENEWAL_COMMAND });
    enforceHost(platform);
    if (runWorker(args.slice(1), native, platform)) {
      return 0;
    }
  }

  const leading = readLeadingOptions(args);
  if (leading.version) {
    recordDiagnostic({ event: 'command', command: 'version' });
    console.log(`abx ${VERSION}`);
    return 0;
  }

  if (leading.reference) {
    recordDiagnostic({ event: 'command', command: 'agent-reference' });
    return help.runAgentReference([...leading.globals, ...leading.rest], COMMANDS);
  }

  if (leading.rest[0] === undefined) {
    if (shouldLaunchBareTui(leading, native, platform)) {
      return dispatch([...leading.globals, 'tui'], native, options);
    }

    recordDiagnostic({ event: 'command', command: 'help' });
    printOverview(COMMANDS);
    return 0;
  }

  return runNamedCommand(leading, native, options);
};

/**
 * Looks up a named command or agent shortcut, handles command help, and delegates execution.
 */
const runNamedCommand = (
  leading: Leading,
  native: Native,
  dispatchOptions: DispatchOptions,
): number => {
  const [verb = '', ...options] = leading.rest;
  const command = findCommand(COMMANDS, verb);
  if (!command) {
    recordDiagnostic({ event: 'usage-rejected', reason: 'unknown-command' });
    throw new UsageError(
      `Unknown command ${JSON.stringify(verb)}.` +
        didYouMean(verb, [...commandWords(COMMANDS), ...AGENT_NAMES]) +
        ' Run abx --help to list commands.',
    );
  }

  const target = selectSubcommand(
    command,
    getAgent(verb) !== undefined ? [verb, ...options] : options,
  );
  recordDiagnostic({ event: 'command', command: target.path });
  const separator = target.args.indexOf(SEPARATOR);
  const helpArgs = separator < 0 ? target.args : target.args.slice(0, separator);
  if (leading.help || helpArgs.some(help.isHelpFlag)) {
    showInvocationHelp(COMMANDS, verb, target, helpArgs);
    return 0;
  }

  return invokeTarget(target, leading.globals, native, dispatchOptions);
};

/**
 * Parses flags, validates host and terminal requirements, enters `-C`, and executes the command.
 */
const invokeTarget = (
  target: Target,
  globals: Array<string>,
  native: Native,
  options: DispatchOptions,
): number => {
  const { platform, boxConstraint } = options;
  const commandFlags = [...target.command.flags, ...GLOBAL_FLAGS];
  const parsed = parseArgs([...globals, ...target.args], {
    command: target.path,
    flags: commandFlags,
    rest: target.command.rest ?? false,
  });
  const flags = commandFlags.flatMap((entry) => (parsed.has(entry.name) ? [entry.name] : []));
  if (flags.length > 0) {
    recordDiagnostic({ event: 'options', flags });
  }

  if (target.path !== 'help' && target.path !== 'status') {
    enforceHost(platform);
  }

  if (target.command.terminal === 'always' && !isatty(STDIN)) {
    throw new CliError('needs-terminal', `abx ${target.path} needs an interactive terminal.`, {
      hint: 'Run it from a terminal, or see abx help ' + target.path + ' for a scriptable form.',
    });
  }

  const directory = parsed.value(DIRECTORY_FLAG);
  const absolute = directory === undefined ? undefined : enterDirectory(directory);
  const toolOptions = {
    scratch: parsed.has(NO_GIT_FLAG),
    all: parsed.has('--all'),
    openCodeLogin: parsed.positionals[0] === 'opencode' && target.path === 'auth login',
  };
  const commandPlatform = platformForCommand(platform, target.path);
  if (!usesVm(target.path)) {
    requireCommandTools(commandPlatform, target.path, toolOptions);
  }

  const { spawnWait } = native;
  const run: RunProcess =
    spawnWait === undefined ? runAndWait : (invocation) => spawnAndWait(invocation, spawnWait);
  return target.command.run(parsed, {
    commands: COMMANDS,
    platform: commandPlatform,
    directory: absolute,
    scratch: toolOptions.scratch,
    dispatch: nestedDispatch(native, platform),
    boxConstraint,
    openHost: commandHost(native, commandPlatform, target.path, toolOptions),
    lock: native.lock,
    replace: native.replace,
    run,
    terminal: native.terminal,
  });
};

/**
 * Bare `abx` opens the interactive TUI on a supported TTY unless help or JSON mode was requested.
 */
const shouldLaunchBareTui = (leading: Leading, native: Native, platform: Platform): boolean =>
  !leading.help &&
  native.terminal !== undefined &&
  platform.host.support !== 'refuse' &&
  process.env.ABX_JSON !== '1' &&
  isatty(STDIN) &&
  isatty(STDOUT);

/**
 * Splits off the global options before the command name. Help, version and reference flags are
 * recorded; -C and --no-git are kept for the command's own parser, which also accepts them later.
 */
const readLeadingOptions = (args: Array<string>): Leading => {
  const leading: Leading = { globals: [], help: false, version: false, reference: false, rest: [] };
  let index = 0;
  for (; index < args.length; index++) {
    const argument = args[index] ?? '';
    if (!argument.startsWith('-') || argument === SEPARATOR) {
      break;
    }

    if (help.isHelpFlag(argument)) {
      leading.help = true;
    } else if (help.isVersionFlag(argument)) {
      leading.version = true;
    } else if (argument === AGENT_REFERENCE_FLAG) {
      leading.reference = true;
    } else if (argument === NO_GIT_FLAG || argument.startsWith(DIRECTORY_FLAG + '=')) {
      leading.globals.push(argument);
    } else if (argument === DIRECTORY_FLAG) {
      leading.globals.push(argument, args[++index] ?? '');
    } else {
      recordDiagnostic({ event: 'usage-rejected', reason: 'unknown-global-option' });
      throw new UsageError(
        `Unknown option ${JSON.stringify(argument)}.` +
          didYouMean(argument, [...GLOBAL_FLAGS, ...TOP_LEVEL_FLAGS].flatMap(flagNames)) +
          ' Put command options after the command name. Run abx --help.',
      );
    }
  }

  leading.rest = args.slice(index);
  return leading;
};

/**
 * Resolves a subcommand named by the first positional argument; options before it, such as -C, stay
 * with the subcommand. A command whose first positional is not a subcommand runs itself, which
 * rejects unexpected positionals.
 */
const selectSubcommand = (command: Command, args: Array<string>): Target => {
  const index = positionalIndices(command, args)[0] ?? -1;
  const sub = command.subcommands?.find((entry) => entry.name === args[index]);
  if (sub === undefined) {
    return { command, path: command.name, args };
  }

  const rest = [...args.slice(0, index), ...args.slice(index + 1)];
  return { command: sub, path: `${command.name} ${sub.name}`, args: rest };
};

/**
 * Returns the indices of positional host arguments, stopping at `--` and skipping option values.
 */
const positionalIndices = (command: Command, args: Array<string>): Array<number> => {
  const valued = valueFlagNames(command);
  const indices: Array<number> = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? '';
    if (argument === SEPARATOR) {
      break;
    }

    if (valued.has(argument)) {
      index++;
    } else if (!argument.startsWith('-')) {
      indices.push(index);
    }
  }

  return indices;
};

/**
 * Lists the long and optional short spelling of a flag definition.
 */
const flagNames = (entry: Flag): Array<string> =>
  entry.short === undefined ? [entry.name] : [entry.name, entry.short];

/**
 * Collects every long and short option name on a command that consumes a following value.
 */
const valueFlagNames = (command: Command): Set<string> =>
  new Set(
    [...command.flags, ...GLOBAL_FLAGS].flatMap((entry) =>
      takesValue(entry) ? flagNames(entry) : [],
    ),
  );

/**
 * Prints the help page for the selected command, agent shortcut, or subtopic.
 */
const showInvocationHelp = (
  commands: ReadonlyArray<Command>,
  verb: string,
  target: Target,
  args: Array<string>,
): void => {
  if (getAgent(verb) !== undefined) {
    help.showHelpTopic(commands, [verb]);
    return;
  }

  const words = target.path.split(' ');
  const positionals = positionalIndices(target.command, args).map((i) => args[i] ?? '');
  // A word that is neither a subcommand nor a subject goes to the topic lookup, which rejects it.
  const subject = target.command.subjectHelp
    ? target.command.subjectHelp.fromArgs(positionals)
    : target.command.subcommands && positionals[0];
  help.showHelpTopic(commands, subject ? [...words, subject] : words);
};

/**
 * Check the command's tools on its first host open, before creating any host state.
 */
function commandHost(
  native: Native,
  platform: Platform,
  command: string,
  tools: Parameters<typeof requireCommandTools>[2],
): CommandContext['openHost'] {
  const target = hostTarget(platform.host);
  let backend: Smolvm | undefined;
  return (options) => {
    const home = checkHome();
    if (options?.fresh === true || !backend) {
      backend = undefined;
      const probe = options?.probe ?? platform.probes.backend(target);
      if (probe.invalidConfiguration && probe.error !== undefined) {
        throw new CliError('backend-unsupported', probe.error);
      }

      const probePlatform =
        options?.probe === undefined
          ? platform
          : { ...platform, probes: { ...platform.probes, backend: () => probe } };
      requireCommandTools(probePlatform, command, tools);
      backend = openSmolvm(target, probe);
    }

    return {
      home: options?.create === false ? home : openHome(),
      backend,
      target,
      lock: native.lock,
      spawnWorker: native.spawnWorker,
    };
  };
}

/**
 * Executes an internal detached credential renewal worker invocation when its arguments match.
 */
const runWorker = (args: Array<string>, native: Native, platform: Platform): boolean => {
  const [workspaceId, name, nonce] = args;
  if (args.length !== RENEWAL_ARGUMENTS || !workspaceId || !name || !nonce) {
    return false;
  }

  const workerPlatform = platformForCommand(platform, RENEWAL_COMMAND);
  const openHost = commandHost(native, workerPlatform, RENEWAL_COMMAND, {});
  runRenewalWorker(openHost(), workspaceId, name, nonce);
  return true;
};
