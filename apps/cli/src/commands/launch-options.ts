import { parseAccess, validateProfileName } from '@agent-box/auth';

import type { LaunchOptions } from '../boxes/launch.ts';
import type { Argument, Command } from './command.ts';
import type { Flag, ParsedArgs } from './flags.ts';

import { AGENT_NAMES, getAgent } from '../agents.ts';
import { parseName } from './box-selection.ts';
import { commandWords } from './command.ts';
import { flag, unexpectedArgument } from './flags.ts';
import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Creation-time option selecting the box network policy (`off` or `restricted`).
 */
const NET = '--net';

/**
 * Repeatable creation-time option adding an exact allowed egress hostname.
 */
const ALLOW = '--allow';

/**
 * Repeatable creation-time option granting comma-separated agent identities to the box.
 */
const AGENTS = '--agents';

/**
 * Option naming the interactive dtach session to open or reattach inside the box.
 */
const SESSION = '--session';

/**
 * Runs a launch as a one-shot command without a pseudo-terminal.
 */
export const NO_TTY_FLAG = '--no-tty';

/**
 * Local alias for `NO_TTY_FLAG` used when building and parsing launch options.
 */
const NO_TTY = NO_TTY_FLAG;

/**
 * Shell-only option that runs the guest shell or one-shot command as root.
 */
const ROOT = '--root';

/**
 * Agent-only creation-time option choosing the credential access route (`masked`, `global`,
 * `local`).
 */
const ACCESS = '--access';

/**
 * Agent-only creation-time option selecting a named host-managed or shared guest login profile.
 */
const AUTH_PROFILE = '--auth-profile';

/**
 * Agent-only creation-time option turning the agent's account connectors on for the new box.
 */
const CONNECTORS = '--connectors';

/**
 * Agent-only creation-time option keeping the agent's account connectors off for the new box.
 */
const NO_CONNECTORS = '--no-connectors';

/**
 * Option refusing implicit box creation when no matching box exists, failing with `no-box`.
 */
const NO_CREATE = '--no-create';

/**
 * Option explicitly permitting box creation even when `ABX_JSON=1` defaults launches to
 * `--no-create`.
 */
const CREATE = '--create';

/**
 * The environment variable that asks for JSON errors. A launch under it also defaults to
 * --no-create, so an agent never creates a box by accident.
 */
const JSON_ENVIRONMENT = 'ABX_JSON';

/**
 * The box argument of a launch, with the rule that picks the box.
 */
export const LAUNCH_BOX_ARGUMENT: Argument = boxArgument(
  'Box name. Without one, a launch reopens the only box in the workspace, fails with ' +
    'ambiguous-box and lists the names when there are several, and creates a box when there ' +
    `is none. With ${NO_CREATE}, or ABX_JSON=1 without ${CREATE}, a missing box is an error ` +
    'instead (no-box).',
);

/**
 * Documents the optional box name with a command-specific description.
 */
function boxArgument(description: string): Argument {
  return { name: 'box', description, optional: true };
}

/**
 * Shared launch options shown for shells and agents.
 */
export const LAUNCH_OPTIONS: ReadonlyArray<Flag> = [
  flag(NET, 'Set the network policy.', {
    choices: ['off', 'restricted'],
    default: 'restricted when any host is allowed (every agent box has its endpoints), else off',
    appliesAt: 'creation',
  }),
  flag(ALLOW, 'Allow an additional exact hostname.', {
    value: 'HOST',
    repeatable: true,
    appliesAt: 'creation',
  }),
  flag(
    AGENTS,
    'Grant these agents, as a comma-separated list. A launched agent is always included.',
    {
      value: 'A,B',
      repeatable: true,
      default: 'only the launched agent, none for a shell',
      appliesAt: 'creation',
    },
  ),
  flag(SESSION, 'Open or reattach to a named interactive session.', {
    short: '-s',
    value: 'NAME',
    default: 'the agent name, shell, or root-shell with --root',
  }),
  flag(NO_TTY, 'Run without a pseudo-terminal, as a one-shot command.'),
  flag(
    NO_CREATE,
    'Fail with no-box instead of creating a box when the named box, or any box when none is ' +
      'named, does not exist. Default when ABX_JSON=1 is set.',
  ),
  flag(CREATE, `Create a missing box even when ABX_JSON=1 is set. The opposite of ${NO_CREATE}.`),
];

/**
 * Options only an agent launch accepts.
 */
export const AGENT_LAUNCH_OPTIONS: ReadonlyArray<Flag> = [
  flag(ACCESS, 'Select the credential access route for the agent.', {
    choices: ['masked', 'global', 'local'],
    default: 'the access saved with abx auth set',
    appliesAt: 'creation',
  }),
  flag(AUTH_PROFILE, 'Select a named host-managed or shared guest login profile.', {
    value: 'NAME',
    appliesAt: 'creation',
  }),
  flag(CONNECTORS, "Load the agent's account connectors (claude.ai connectors) in the box.", {
    default: 'the setting saved with abx auth connectors',
    appliesAt: 'creation',
  }),
  flag(NO_CONNECTORS, `Keep account connectors off in the box. The opposite of ${CONNECTORS}.`, {
    appliesAt: 'creation',
  }),
];

/**
 * Options only a shell launch accepts.
 */
export const SHELL_LAUNCH_OPTIONS: ReadonlyArray<Flag> = [
  flag(ROOT, 'Run the guest shell or command as root.'),
];

/**
 * Shared shell and agent launch behavior shown in the reference.
 */
export const LAUNCH_NOTES = [
  'Build an image first (abx image build). New boxes start from the current commit in a Git ' +
    'checkout, and with an empty /work elsewhere. Reopen a box by name from the same ' +
    'directory, or from anywhere with -C DIR.',
  'Arguments after -- go to the guest verbatim. A one-shot launch (a guest command after --, ' +
    "--no-tty, or no terminal) exits with the guest command's exit status, or 125 when abx " +
    'itself fails, so 1 or 2 may come from the guest rather than abx.',
  'Scripts and agents should name the box and pass --no-create, so a typo cannot create one.',
  String.raw`Detach with Ctrl-\. Reopen the same box and session to reattach.`,
  'A creation option that differs from the recorded value of an existing box fails with ' +
    "fixed-option. --allow hosts need only be among the box's allowed hosts.",
];

/**
 * Converts parsed launch arguments into launch options. `positionals` holds at most the box name.
 * `commands` supplies the names that trigger a warning when used for a new box.
 */
export const parseLaunchOptions = (
  command: string,
  args: ParsedArgs,
  positionals: ReadonlyArray<string>,
  commands: ReadonlyArray<Command>,
): LaunchOptions => {
  const [name, extra] = positionals;
  if (extra !== undefined) {
    throw unexpectedArgument(command, extra);
  }

  const guest = args.rest ?? [];
  if (args.rest !== undefined && guest.length === 0) {
    throw new UsageError('Provide an argument after --.');
  }

  const options: LaunchOptions = {
    allowedHosts: [...args.values(ALLOW)],
    command: [...guest],
    root: args.has(ROOT),
    noTty: args.has(NO_TTY),
    create: parseCreate(args),
    reservedNames: [...commandWords(commands), ...AGENT_NAMES],
  };
  if (name !== undefined) {
    options.name = parseName(name, 'box');
  }

  const network = args.value(NET);
  if (network === 'off' || network === 'restricted') {
    options.network = network;
  }

  if (args.has(AGENTS)) {
    options.agents = args.values(AGENTS).flatMap((value) => value.split(',').map(parseAgentName));
  }

  const session = args.value(SESSION);
  if (session !== undefined) {
    options.session = parseName(session, 'session');
  }

  const access = args.value(ACCESS);
  if (access !== undefined) {
    options.access = parseAccess(access);
  }

  const profile = args.value(AUTH_PROFILE);
  if (profile !== undefined) {
    options.loginProfile = parseProfile(profile);
  }

  const connectors = parseConnectors(args);
  if (connectors !== undefined) {
    options.connectors = connectors;
  }

  return options;
};

/**
 * Whether a missing box may be created: yes by default, no with --no-create, and no under
 * ABX_JSON=1 unless --create is given.
 */
function parseCreate(args: ParsedArgs): boolean {
  if (args.has(CREATE) && args.has(NO_CREATE)) {
    throw new UsageError(`Choose ${CREATE} or ${NO_CREATE}.`);
  }

  if (args.has(CREATE)) {
    return true;
  }

  return !args.has(NO_CREATE) && process.env[JSON_ENVIRONMENT] !== '1';
}

/**
 * Reads `--connectors` or `--no-connectors`, or undefined when neither is given.
 */
function parseConnectors(args: ParsedArgs): boolean | undefined {
  if (args.has(CONNECTORS) && args.has(NO_CONNECTORS)) {
    throw new UsageError(`Choose ${CONNECTORS} or ${NO_CONNECTORS}.`);
  }

  if (args.has(CONNECTORS)) {
    return true;
  }

  return args.has(NO_CONNECTORS) ? false : undefined;
}

/**
 * Validates a `--auth-profile` argument and wraps profile-name errors as a CLI `UsageError`.
 */
function parseProfile(value: string): string {
  try {
    return validateProfileName(value);
  } catch (error) {
    const reason = error instanceof Error ? ' ' + error.message : '';
    throw new UsageError(`Invalid ${AUTH_PROFILE} ${JSON.stringify(value)}.${reason}`);
  }
}

/**
 * Ensures an entry from `--agents` names a built-in agent, throwing a `UsageError` with a
 * suggestion otherwise.
 */
function parseAgentName(name: string): string {
  if (getAgent(name) === undefined) {
    throw new UsageError(
      `Unknown agent ${JSON.stringify(name)} in ${AGENTS}.` +
        didYouMean(name, AGENT_NAMES) +
        ` Choose from ${AGENT_NAMES.join(', ')}.`,
    );
  }

  return name;
}
