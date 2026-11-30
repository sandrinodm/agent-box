import { hostTarget } from '@agent-box/host-platform';
import { isatty } from 'node:tty';

import type { Platform } from '../../platform/requirements.ts';
import type { Argument, Command } from '../command.ts';
import type { ParsedArgs } from '../flags.ts';
import type { AuthSubject } from './subject.ts';

import { AGENT_NAMES, getAgent } from '../../agents.ts';
import { readAuthConfig } from '../../auth/config.ts';
import { activeAuthEvidence, verifyProvider } from '../../auth/verification/provider.ts';
import {
  boundAgents,
  refreshBoxCredentials,
  revokeBoxCredential,
} from '../../boxes/credentials/credential-actions.ts';
import { boxRenewalStatus } from '../../boxes/credentials/renewal-status.ts';
import { requireBox } from '../../boxes/state.ts';
import { checkHome, configPath } from '../../home.ts';
import { beginActivity, step } from '../../output/progress.ts';
import { printResult } from '../../output/terminal.ts';
import { currentPlatform, platformTarget } from '../../platform/requirements.ts';
import { parseName, withSelectedBox } from '../box-selection.ts';
import { flag, unexpectedArgument } from '../flags.ts';
import { JSON_FLAG, printJson } from '../json-output.ts';
import { didYouMean } from '../suggest.ts';
import { UsageError } from '../usage-error.ts';
import {
  ACCESS_FLAG,
  CHECKOUT_FLAG,
  FROM_FLAG,
  MODE_FLAG,
  PROFILE_FLAG,
  PROVIDER_FLAG,
  REPO_FLAG,
} from './auth-flags.ts';
import { runAuthLogin, runAuthSet } from './configure.ts';
import { describeAuthSubject, GITHUB_AUTH_NOTE, GITHUB_MAPPING_USAGE } from './help.ts';
import { authStatusJson, printAuthStatus, printBoxRenewal } from './status.ts';
import { resolveAuthAgent, resolveAuthSubject } from './subject.ts';

/**
 * List of supported auth subjects for usage errors.
 */
const SUBJECTS = `${AGENT_NAMES.join(', ')}, or github`;

/**
 * Shared positional argument definition for subcommands that require a single agent name.
 */
const AGENT_ARGUMENT: Argument = {
  /**
   * Positional placeholder shown in usage lines and help tables.
   */
  name: 'agent',

  /**
   * Help text enumerating the built-in agent identifiers accepted here.
   */
  description: `One of ${AGENT_NAMES.join(', ')}.`,
};

/**
 * Resolves `abx help auth <subject>` and `abx help auth <subcommand> <subject>` topics.
 */
const SUBJECT_HELP = {
  /**
   * Extracts the first positional help argument as the auth subject to describe.
   */
  fromArgs: ([subject]: Array<string>) => subject,

  /**
   * Renders detailed authentication mode and route documentation for one subject.
   */
  describe: describeAuthSubject,
};

/**
 * Implements `abx auth status` for inspecting configured modes, verification, or box renewal.
 */
const statusCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'status',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Show available modes, saved settings and verification.',

  /**
   * Synopsis lines covering subject inspection and per-box renewal inspection.
   */
  usage: ['abx auth status [agent | github] [--json]', 'abx auth status --box NAME [--json]'],

  /**
   * Optional subject filter; mutually exclusive with `--box`.
   */
  arguments: [
    { name: 'agent | github', description: 'Limit the report to one subject.', optional: true },
  ],

  /**
   * Output format and box-scoped renewal inspection options.
   */
  flags: [
    JSON_FLAG,
    flag('--box', 'Inspect renewal for a box in this workspace.', { value: 'NAME' }),
  ],

  /**
   * Never prompts interactively, so it is safe to run in non-TTY scripts.
   */
  terminal: 'never',

  /**
   * Documents the `--json` payload emitted for subject status and `--box` renewal queries.
   */
  json: {
    description:
      'Authentication support per agent and for GitHub. "configured" is the saved selection or ' +
      'null. Each mode appears once per access route; unsupported modes have access null. ' +
      '"agents" is empty for the github subject, and "github" is null for an agent subject. With --box the result contains box, machine, worker, action and credentials (agent, state, checkedAt and expiresAt in Unix milliseconds).',
    shape: {
      agents: [
        {
          name: 'string',
          configured: {
            provider: 'string',
            mode: 'string',
            access: 'masked | global | local',
            profile: 'string | null',
          },
          modes: [
            {
              provider: 'string',
              mode: 'string',
              kind: 'credential | host-login | native-login | unsupported',
              access: 'masked | global | local | null',
              status: 'verified | unverified | experimental | unsupported',
              configured: 'boolean',
              description: 'string',
            },
          ],
        },
      ],
      github: { status: 'unverified', credentialBinding: 'boolean', mappings: 'number' },
    },
  },

  /**
   * Clarifies that bare `abx auth` delegates to this status report.
   */
  notes: ['abx auth alone shows the status of every agent and GitHub.'],

  /**
   * Representative invocations displayed in `abx help auth status`.
   */
  examples: ['abx auth status', 'abx auth status codex', 'abx auth status --json'],

  /**
   * Enables subject-specific help via `abx help auth status <subject>`.
   */
  subjectHelp: SUBJECT_HELP,

  /**
   * Prints either box renewal state (when `--box` is passed) or auth config/verification status.
   */
  run: (args, context) => {
    const [name, extra] = args.positionals;
    if (extra !== undefined) {
      throw unexpectedArgument('auth status', extra);
    }

    const box = args.value('--box');
    if (box !== undefined) {
      if (name !== undefined) {
        throw new UsageError('Choose a subject or --box NAME.');
      }

      withSelectedBox(context, { name: parseName(box, 'box') }, (ctx, selected) => {
        const status = boxRenewalStatus(ctx, requireBox(ctx.home, ctx.workspaceId, selected));
        printBoxRenewal(status, args.has(JSON_FLAG.name));
      });
      return 0;
    }

    showStatus(name === undefined ? undefined : resolveAuthSubject(name), args, context.platform);
    return 0;
  },
};

/**
 * Implements `abx auth set` for persisting an agent auth selection or GitHub mapping.
 */
const setCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'set',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Save how an agent authenticates, or an explicit GitHub mapping.',

  /**
   * Synopsis lines for agent selection, profile selection, and GitHub mappings.
   */
  usage: [
    'abx auth set <agent> [--provider PROVIDER] [--mode MODE] [--access ACCESS] [--from URI]',
    'abx auth set <agent> --provider PROVIDER --mode MODE --profile NAME',
    GITHUB_MAPPING_USAGE,
  ],

  /**
   * Required subject identifying either an agent or `github`.
   */
  arguments: [{ name: 'agent | github', description: 'The subject to configure.' }],

  /**
   * Agent credential, host profile, and GitHub mapping options validated per subject.
   */
  flags: [PROVIDER_FLAG, MODE_FLAG, ACCESS_FLAG, FROM_FLAG, PROFILE_FLAG, REPO_FLAG, CHECKOUT_FLAG],

  /**
   * Requires a TTY only when prompting for an API key to store in the keyring.
   */
  terminal: 'unless --from is given or the mode needs no secret',

  /**
   * Explains keyring prompting, `--profile` prerequisites, and GitHub mapping rules.
   */
  notes: [
    'Without --from, an API key is read from a terminal prompt and stored in the keyring.',
    '--profile selects an existing host-managed login; create one with abx auth login.',
    'See abx help auth <agent> for the modes and access routes of one agent.',
    GITHUB_AUTH_NOTE,
  ],

  /**
   * Representative invocations covering keyring, external URI, and native-login modes.
   */
  examples: [
    'abx auth set claude',
    "abx auth set claude --from 'op://Development/Anthropic/api-key'",
    'abx auth set codex --provider openai --mode device --access local',
  ],

  /**
   * Enables subject-specific help via `abx help auth set <subject>`.
   */
  subjectHelp: SUBJECT_HELP,

  /**
   * Resolves the subject and writes the validated auth configuration under the config lock.
   */
  run: (args, context) => {
    const name = requireOne(args, 'set', 'Choose what to configure');
    runAuthSet(resolveAuthSubject(name), args, context.lock, platformTarget(context.platform));
    return 0;
  },
};

/**
 * Implements `abx auth login` for creating and selecting a host-managed native login profile.
 */
const loginCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'login',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Sign into a host-managed profile with the native client and select it.',

  /**
   * Synopsis line for native host-login enrollment.
   */
  usage: ['abx auth login <agent> [--provider PROVIDER] [--mode MODE] [--profile NAME]'],

  /**
   * Required agent name; `github` is not accepted for native host logins.
   */
  arguments: [AGENT_ARGUMENT],

  /**
   * Provider, login mode, masked-only access check, and profile naming options.
   */
  flags: [
    PROVIDER_FLAG,
    flag(
      MODE_FLAG.name,
      'Select the login method. The default, api-key, cannot sign in; choose a mode listed by ' +
        'abx help auth <agent>.',
      { value: 'MODE' },
    ),
    ACCESS_FLAG,
    {
      ...PROFILE_FLAG,
      description: 'Name the new host-managed login profile.',
      default: 'default',
    },
  ],

  /**
   * Always requires an interactive terminal for the native client sign-in flow.
   */
  terminal: 'always',

  /**
   * Documents the masked-access constraint and interactive browser/device-code flow.
   */
  notes: [
    'Only modes with masked access support a host-managed login. The access is always masked.',
    'The native client may open a browser or show a device code.',
  ],

  /**
   * Representative invocation displayed in `abx help auth login`.
   */
  examples: ['abx auth login codex --provider openai --mode device --profile work'],

  /**
   * Enables agent-specific help via `abx help auth login <agent>`.
   */
  subjectHelp: SUBJECT_HELP,

  /**
   * Runs the native host client login flow and records the resulting profile as selected.
   */
  run: (args, context) => {
    const name = requireOne(args, 'login', 'Choose the agent to sign in');
    runAuthLogin(
      resolveAuthAgent(name, 'login'),
      args,
      context.lock,
      platformTarget(context.platform),
    );
    return 0;
  },
};

/**
 * Implements `abx auth verify` to probe an agent's configured credential in a temporary box.
 */
const verifyCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'verify',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Probe the configured host credential on the active image.',

  /**
   * Synopsis line for credential verification.
   */
  usage: ['abx auth verify <agent>'],

  /**
   * Required agent name to verify against the active base image.
   */
  arguments: [AGENT_ARGUMENT],

  /**
   * Accepts no command-specific options.
   */
  flags: [],

  /**
   * Runs non-interactively without reading from stdin.
   */
  terminal: 'never',

  /**
   * Verification boots a temporary probe machine from the image.
   */
  bootsProbeMachine: true,

  /**
   * Warns that verification starts a probe VM and may trigger billable provider calls.
   */
  notes: ['Starts a short-lived box from the active image. May incur provider charges.'],

  /**
   * Representative invocation displayed in `abx help auth verify`.
   */
  examples: ['abx auth verify claude'],

  /**
   * Enables agent-specific help via `abx help auth verify <agent>`.
   */
  subjectHelp: SUBJECT_HELP,

  /**
   * Opens the VM host and runs the live provider probe for the requested agent.
   */
  run: (args, context) => {
    const name = requireOne(args, 'verify', 'Choose the agent to verify');
    beginActivity('Auth verify', name);
    step('Open smolvm', { transient: true });
    verifyProvider(context.openHost(), resolveAuthAgent(name, 'verify'));
    return 0;
  },
};

/**
 * Implements `abx auth refresh` to rotate or redeliver bound credentials into a running box.
 */
const refreshCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'refresh',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Refresh the credentials bound to a running box.',

  /**
   * Synopsis line for refreshing all host-managed logins or one agent in a box.
   */
  usage: ['abx auth refresh <box> [agent]'],

  /**
   * Required box name and optional agent filter.
   */
  arguments: [
    { name: 'box', description: 'A running box in the current workspace.' },
    {
      name: 'agent',
      description: 'Refresh only this agent. Defaults to every host-managed login of the box.',
      optional: true,
    },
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
   * Notes that box lookup is scoped to the current workspace unless `-C` is passed.
   */
  notes: ['Run from the workspace that owns the box, or pass -C DIR.'],

  /**
   * Representative invocations for whole-box and single-agent credential refresh.
   */
  examples: ['abx auth refresh fix-auth', 'abx auth refresh fix-auth codex'],

  /**
   * Locks the selected box and refreshes its matching bound credentials.
   */
  run: (args, context) => {
    const { box, agent } = readBinding(args, 'refresh');
    beginActivity('Auth refresh', box);
    withSelectedBox(context, { name: box }, (ctx, name) => {
      step(`Refresh ${agent ?? 'host-managed'} credentials in ${name}`);
      refreshBoxCredentials(ctx, requireBox(ctx.home, ctx.workspaceId, name), agent);
      report(`Refreshed ${agent ?? 'host-managed'} credentials for ${name}.`);
    });
    return 0;
  },
};

/**
 * Implements `abx auth revoke` to strip credential bindings from a box and its saved state.
 */
const revokeCommand: Command = {
  /**
   * Subcommand token matched after `abx auth`.
   */
  name: 'revoke',

  /**
   * One-line description printed in `abx help auth`.
   */
  summary: 'Remove the credential bindings of a box.',

  /**
   * Synopsis line for revoking all bound credentials or one agent on a box.
   */
  usage: ['abx auth revoke <box> [agent]'],

  /**
   * Required box name and optional agent filter.
   */
  arguments: [
    { name: 'box', description: 'A box in the current workspace.' },
    {
      name: 'agent',
      description: 'Revoke only this agent. Defaults to every agent bound to the box.',
      optional: true,
    },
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
   * Notes that box lookup is scoped to the current workspace unless `-C` is passed.
   */
  notes: ['Run from the workspace that owns the box, or pass -C DIR.'],

  /**
   * Representative invocations for revoking all or one agent's credentials from a box.
   */
  examples: ['abx auth revoke fix-auth', 'abx auth revoke fix-auth claude'],

  /**
   * Removes each target binding from the VM and re-reads box state between revocations.
   */
  run: (args, context) => {
    const { box, agent } = readBinding(args, 'revoke');
    withSelectedBox(context, { name: box }, (ctx, name) => {
      const agents =
        agent === undefined ? boundAgents(requireBox(ctx.home, ctx.workspaceId, name)) : [agent];
      if (agents.length === 0) {
        throw new Error(`Box ${name} has no bound credentials.`);
      }

      beginActivity('Auth revoke', name);
      for (const entry of agents) {
        step(`Revoke ${entry} in ${name}`);
        // Each revocation rewrites the state, so read it again for the next one.
        revokeBoxCredential(ctx, requireBox(ctx.home, ctx.workspaceId, name), entry);
      }

      report(`Revoked ${agents.join(', ')} credentials for ${name}.`);
    });
    return 0;
  },
};

/**
 * Ordered subcommands exposed under `abx auth` and listed in its combined usage help.
 */
const AUTH_SUBCOMMANDS: Array<Command> = [
  statusCommand,
  setCommand,
  loginCommand,
  verifyCommand,
  refreshCommand,
  revokeCommand,
];

/**
 * Discovers, configures, verifies, refreshes, and revokes agent credentials.
 */
export const authCommand: Command = {
  /**
   * Top-level command name dispatched by the CLI router.
   */
  name: 'auth',

  /**
   * One-line description printed in `abx help`.
   */
  summary: 'Inspect and configure agent credentials.',

  /**
   * Combined usage lines for bare `abx auth` and all auth subcommands.
   */
  usage: ['abx auth [--json]', ...AUTH_SUBCOMMANDS.flatMap((entry) => entry.usage)],

  /**
   * Options accepted by bare `abx auth` (which delegates to `auth status`).
   */
  flags: [JSON_FLAG],

  /**
   * Bare `abx auth` only reads status and never prompts for input.
   */
  terminal: 'never',

  /**
   * Registered auth subcommands dispatched when a matching first positional is given.
   */
  subcommands: AUTH_SUBCOMMANDS,

  /**
   * Points users to bare status behavior, subcommand help, and GitHub mapping docs.
   */
  notes: [
    'abx auth alone is abx auth status.',
    'Run abx help auth <subcommand> for one form, or abx help auth <agent> for one agent.',
    GITHUB_AUTH_NOTE,
  ],

  /**
   * Representative invocations displayed in `abx help auth`.
   */
  examples: ['abx auth', 'abx auth status claude', 'abx auth set claude', 'abx auth verify claude'],

  /**
   * Enables subject-specific help via `abx help auth <subject>`.
   */
  subjectHelp: SUBJECT_HELP,

  /**
   * Shows status for all subjects when called with no positional, or rejects unknown subcommands.
   */
  run: (args, context) => {
    const [first] = args.positionals;
    if (first !== undefined) {
      throw unknownSubcommand(first);
    }

    showStatus(undefined, args, context.platform);
    return 0;
  },
};

/**
 * Reads saved auth configuration and active verification evidence, then prints text or JSON. Skips
 * backend probing when `subject` is `'github'`.
 */
function showStatus(
  subject: AuthSubject | undefined,
  args: ParsedArgs,
  platform: Platform = currentPlatform(),
): void {
  const home = checkHome();
  const config = readAuthConfig(configPath(home));
  const target = hostTarget(platform.host);
  const evidence =
    subject === 'github'
      ? undefined
      : activeAuthEvidence(home, target, () => platform.probes.backend(target));
  if (args.has(JSON_FLAG.name)) {
    printJson(authStatusJson(config, subject, evidence));
  } else {
    printAuthStatus(config, subject, evidence);
  }
}

/**
 * Validates that exactly one positional subject argument was passed and returns it. Throws
 * `UsageError` when missing or when trailing positionals are present.
 */
function requireOne(args: ParsedArgs, command: string, prompt: string): string {
  const [name, extra] = args.positionals;
  if (name === undefined) {
    const subject = command === 'set' ? 'agent | github' : 'agent';
    const choices = command === 'set' ? SUBJECTS : AGENT_NAMES.join(', ');
    throw new UsageError(`${prompt}: abx auth ${command} <${subject}>, one of ${choices}.`);
  }

  if (extra !== undefined) {
    throw unexpectedArgument(`auth ${command}`, extra);
  }

  return name;
}

/**
 * Parses and validates `<box> [agent]` positionals for `auth refresh` and `auth revoke`. Throws
 * `UsageError` if the box name is missing, invalid, or followed by extra arguments.
 */
function readBinding(args: ParsedArgs, command: 'refresh' | 'revoke') {
  const [box, agent, extra] = args.positionals;
  if (box === undefined) {
    throw new UsageError(`Name the box: abx auth ${command} <box> [agent].`);
  }

  if (extra !== undefined) {
    throw unexpectedArgument(`auth ${command}`, extra);
  }

  return {
    box: parseName(box, 'box'),
    agent: agent === undefined ? undefined : resolveAuthAgent(agent, command).id,
  };
}

/**
 * Prints a completion summary to stdout only when stdout is an interactive terminal.
 */
function report(message: string): void {
  if (isatty(1)) {
    printResult('Authentication', message);
  }
}

/**
 * Builds a `UsageError` for an unrecognized `abx auth` subcommand, hinting at `auth set`/`status`
 * when the word matches a known agent or `github`.
 */
function unknownSubcommand(word: string): UsageError {
  const names = authCommand.subcommands?.map((entry) => entry.name) ?? [];
  const agentHint =
    getAgent(word) !== undefined || word === 'github'
      ? ` To configure it, run abx auth set ${word}; to inspect it, run abx auth status ${word}.`
      : didYouMean(word, names);
  return new UsageError(
    `Unknown auth subcommand ${JSON.stringify(word)}.${agentHint} ` +
      `Choose ${names.join(', ')}. See abx help auth.`,
  );
}
