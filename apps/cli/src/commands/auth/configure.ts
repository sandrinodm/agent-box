import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';
import type { AuthAccess } from '@agent-box/auth';
import type { HostTarget } from '@agent-box/host-platform';

import { bindsCredential } from '@agent-box/agent-api';
import {
  loginReference,
  parseAccess,
  parseSecretReference,
  providerRuntime,
  storeKeyringSecret,
  supportsAccess,
  validateProfileName,
} from '@agent-box/auth';
import { detectHostTarget } from '@agent-box/host-platform';
import { realpathSync, statSync } from 'node:fs';
import { isatty } from 'node:tty';

import type { AuthConfig } from '../../auth/config.ts';
import type { Lock } from '../../lock.ts';
import type { ParsedArgs } from '../flags.ts';

import { availableAuthAccess } from '../../agents.ts';
import {
  readAuthConfig,
  validateGitHubConfig,
  withAuthConfigLock,
  writeAuthConfig,
} from '../../auth/config.ts';
import { loginHostProfile, selectHostProfile } from '../../auth/host-login/profiles.ts';
import { notice, printResult } from '../../output/terminal.ts';
import { UsageError } from '../usage-error.ts';
import { AUTH_FLAG_NAMES } from './auth-flags.ts';
import { showGitHubStatus } from './status.ts';

/**
 * Host-managed login profile name used by `abx auth login` when `--profile` is omitted.
 */
const DEFAULT_PROFILE = 'default';

/**
 * Flags that apply only to agent subjects and are rejected for `abx auth set github`.
 */
const AGENT_ONLY_FLAGS = [
  AUTH_FLAG_NAMES.provider,
  AUTH_FLAG_NAMES.mode,
  AUTH_FLAG_NAMES.access,
  AUTH_FLAG_NAMES.profile,
];

/**
 * Flags that apply only to `abx auth set github` and are rejected for agent subjects.
 */
const GITHUB_ONLY_FLAGS = [AUTH_FLAG_NAMES.repo, AUTH_FLAG_NAMES.checkout];

/**
 * Normalized provider, mode, and access filters extracted from CLI flags for mode resolution.
 */
type Selection = {
  /**
   * Optional provider name from `--provider`, or undefined to match any provider offering `mode`.
   */
  provider: string | undefined;

  /**
   * Requested mode name from `--mode`, or undefined to use the agent's `defaultAuthMode`.
   */
  mode: string | undefined;

  /**
   * Validated access route from `--access`, or undefined to leave access unconstrained.
   */
  access: AuthAccess | undefined;
};

/**
 * Saves an explicit authentication choice for an agent or a GitHub mapping (`abx auth set`). Throws
 * a usage error for options that do not apply to the subject.
 */
export const runAuthSet = (
  subject: AgentAdapter | 'github',
  args: ParsedArgs,
  lock: Lock,
  target = detectHostTarget(),
): void => {
  if (subject === 'github') {
    rejectFlags(
      args,
      AGENT_ONLY_FLAGS,
      'abx auth set github accepts only --repo, --checkout and --from.',
    );
    withAuthConfigLock(lock, () => configureGitHub(readAuthConfig(), args));
    return;
  }

  rejectFlags(args, GITHUB_ONLY_FLAGS, '--repo and --checkout apply only to abx auth set github.');
  withAuthConfigLock(lock, (home) => {
    // A profile names a host-managed login, so it narrows the choice to those modes.
    const purpose = args.has(AUTH_FLAG_NAMES.profile) ? 'profile' : 'set';
    const selected = selectMode(subject, readSelection(args), purpose);
    const from = sourceFor(subject, selected, args, { home, lock, target });
    saveSelection(readAuthConfig(), subject, selected, from);
  });
};

/**
 * Signs into a host-managed profile with the agent's native client and selects it (`abx auth
 * login`). The profile defaults to "default".
 */
export const runAuthLogin = (
  agent: AgentAdapter,
  args: ParsedArgs,
  lock: Lock,
  target = detectHostTarget(),
): void => {
  const selection = readSelection(args);
  if (selection.access !== undefined && selection.access !== 'masked') {
    throw new UsageError(
      'abx auth login signs into a host-managed profile, which uses --access masked. ' +
        `For ${selection.access} access, use abx auth set ${agent.id} ` +
        `--access ${selection.access}.`,
    );
  }

  withAuthConfigLock(lock, (home) => {
    const selected = selectMode(agent, selection, 'login');
    if (selected.kind !== 'host-login') {
      throw hostLoginOnly(agent);
    }

    const profile = readProfile(args) ?? DEFAULT_PROFILE;
    const client = selected.client.agent;
    const { account } = loginHostProfile({ home, lock, client, profile, target });
    const from = loginReference({ client, profile, account });
    saveSelection(readAuthConfig(), agent, selected, from);
  });
};

/**
 * Turns an agent's account connectors on or off for new boxes (`abx auth connectors`). Throws a
 * usage error for an agent without connectors.
 */
export const runAuthConnectors = (agent: AgentAdapter, enabled: boolean, lock: Lock): void => {
  const { connectors } = agent;
  if (connectors === undefined) {
    throw new UsageError(`${agent.id} has no account connectors.`);
  }

  withAuthConfigLock(lock, () => {
    const config = readAuthConfig();
    const others = config.connectors.filter((name) => name !== agent.id);
    writeAuthConfig({ ...config, connectors: enabled ? [...others, agent.id] : others });
  });

  const state = enabled ? 'on' : 'off';
  printResult('Authentication', `Turned ${agent.id} connectors ${state} for new boxes.`);
  if (enabled) {
    notice(connectors.detail);
  }
};

/**
 * Why a mode is being selected: `set` saves any mode, `login` signs into a host-managed login and
 * `profile` selects an existing one. The last two consider only host-managed logins.
 */
type Purpose = 'set' | 'login' | 'profile';

/**
 * Picks the one authentication mode matching the requested provider, mode and access. Throws a
 * usage error naming the missing option when several modes match, or when none does.
 */
export const selectMode = (
  agent: AgentAdapter,
  selection: Selection,
  purpose: Purpose,
): AgentAuthMode => {
  const { provider, access } = selection;
  const mode = selection.mode ?? agent.defaultAuthMode;
  const candidates = agent.authModes.filter(
    (candidate) =>
      candidate.kind !== 'unsupported' &&
      (purpose === 'set' || candidate.kind === 'host-login') &&
      candidate.mode === mode &&
      (provider === undefined || candidate.provider === provider) &&
      (access === undefined || supportsAccess(candidate, access)),
  );
  const [selected] = candidates;
  if (selected === undefined) {
    throw noMatchingMode(agent, purpose);
  }

  if (candidates.length === 1) {
    return selected;
  }

  const providers = new Set(candidates.map((candidate) => candidate.provider));
  if (providers.size > 1) {
    throw new UsageError(
      `More than one provider offers ${agent.id} --mode ${mode}. ` +
        `Choose --provider ${[...providers].join('|')}.`,
    );
  }

  const routes = [...new Set(candidates.flatMap(availableAuthAccess))];
  throw new UsageError(
    `${agent.id} ${selected.provider}/${mode} is available with more than one access route. ` +
      `Choose --access ${routes.join('|')}.`,
  );
};

/**
 * Extracts and validates the provider, mode, and access options from parsed CLI flags.
 */
function readSelection(args: ParsedArgs): Selection {
  const requested = args.value(AUTH_FLAG_NAMES.access);
  return {
    provider: args.value(AUTH_FLAG_NAMES.provider),
    mode: args.value(AUTH_FLAG_NAMES.mode),
    access: requested === undefined ? undefined : parseAccess(requested),
  };
}

/**
 * Reads and validates `--profile` if present, wrapping validation failures in a `UsageError`.
 */
function readProfile(args: ParsedArgs): string | undefined {
  const value = args.value(AUTH_FLAG_NAMES.profile);
  if (value === undefined) {
    return undefined;
  }

  try {
    return validateProfileName(value);
  } catch (error) {
    const reason = error instanceof Error ? ' ' + error.message : '';
    throw new UsageError(`Invalid --profile ${JSON.stringify(value)}.${reason}`);
  }
}

/**
 * Throws a `UsageError` with `message` if any disallowed flag name appears in `args`.
 */
function rejectFlags(args: ParsedArgs, names: ReadonlyArray<string>, message: string): void {
  if (names.some((name) => args.has(name))) {
    throw new UsageError(message);
  }
}

/**
 * Resolves the persisted credential source URI for the selected mode, validating mode-specific
 * flags and prompting for a keyring secret or looking up an existing host profile when required.
 */
function sourceFor(
  agent: AgentAdapter,
  selected: AgentAuthMode,
  args: ParsedArgs,
  host: { home: string; lock: Lock; target: HostTarget },
): string {
  const profile = readProfile(args);
  if (selected.kind === 'host-login') {
    if (profile === undefined || args.has(AUTH_FLAG_NAMES.from)) {
      throw new UsageError(
        `Sign in with abx auth login ${agent.id} --provider ${selected.provider} ` +
          `--mode ${selected.mode} [--profile NAME], or select an existing host profile with ` +
          '--profile NAME.',
      );
    }

    const client = selected.client.agent;
    const { account } = selectHostProfile({ ...host, client, profile });
    return loginReference({ client, profile, account });
  }

  if (selected.kind === 'native-login') {
    if (args.has(AUTH_FLAG_NAMES.from)) {
      throw new UsageError('Guest-native login does not accept a host credential (--from).');
    }

    return args.value(AUTH_FLAG_NAMES.access) === 'global' ? 'native://global' : 'native://guest';
  }

  return configureSecret(agent, selected, args, host.target);
}

/**
 * Replaces the agent's saved entry in auth config, writes the config file, and prints confirmation.
 */
function saveSelection(
  config: AuthConfig,
  agent: AgentAdapter,
  selected: AgentAuthMode,
  from: string,
): void {
  const agents = config.agents.filter((entry) => entry.agent !== agent.id);
  agents.push({ agent: agent.id, provider: selected.provider, mode: selected.mode, from });
  writeAuthConfig({ ...config, agents });
  printResult('Authentication', `Saved ${agent.id} ${selected.provider} ${selected.mode}.`);
}

/**
 * Validates `--from` or stores a new secret in the host keyring when `--from` is omitted, returning
 * the secret reference URI to persist. Keyring setup requires a TTY and a verification probe.
 */
function configureSecret(
  agent: AgentAdapter,
  selected: AgentAuthMode,
  args: ParsedArgs,
  target: HostTarget,
): string {
  const account = `${agent.id}:${selected.provider}:${selected.mode}`;
  const supplied = args.value(AUTH_FLAG_NAMES.from);
  const from = supplied ?? `keyring://${account}`;
  parseSecretReference(from);

  if (supplied === undefined) {
    const probed = bindsCredential(selected) && selected.probe !== undefined;
    if (!probed) {
      throw new Error(
        `Keyring setup requires a mode with a verification probe. Run abx help auth ${agent.id} ` +
          'to see available modes.',
      );
    }

    if (!isatty(0) || !isatty(2)) {
      throw new Error(
        'Keyring setup requires a terminal. Supply --from to save a provider reference.',
      );
    }

    notice(
      `Enter the ${selected.provider}/${selected.mode} secret for ${agent.id}. ${selected.detail}`,
    );
    storeKeyringSecret(account, providerRuntime(target));
  }

  return from;
}

/**
 * Validates and saves a GitHub repository checkout mapping in auth config, then prints status.
 */
function configureGitHub(config: AuthConfig, args: ParsedArgs): void {
  const repo = args.value(AUTH_FLAG_NAMES.repo);
  const checkout = args.value(AUTH_FLAG_NAMES.checkout);
  const from = args.value(AUTH_FLAG_NAMES.from);
  if (repo === undefined || checkout === undefined || from === undefined) {
    throw new UsageError(
      'abx auth set github requires --repo OWNER/REPO, --checkout PATH and --from URI.',
    );
  }

  const canonicalCheckout = validateCheckout(checkout);
  const entry = { repo: repo.toLowerCase(), checkout: canonicalCheckout, from };
  validateGitHubConfig(entry);

  const github = config.github.filter((previous) => previous.repo !== entry.repo);
  github.push(entry);
  writeAuthConfig({ ...config, github });
  showGitHubStatus({ ...config, github });
}

/**
 * Resolves a `--checkout` path to its canonical realpath and verifies it is an existing directory.
 * Throws a `UsageError` for relative paths and a sanitized error if the path is missing or not a
 * directory.
 */
function validateCheckout(checkout: string): string {
  if (!checkout.startsWith('/')) {
    throw new UsageError('--checkout must be an absolute path.');
  }

  try {
    const resolved = realpathSync(checkout);
    if (statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {
    // Filesystem diagnostics may contain user-supplied paths.
  }

  throw new Error('The explicit GitHub checkout must be an existing directory.');
}

/**
 * Builds the `UsageError` explaining why no auth mode matched for the requested selection purpose.
 */
function noMatchingMode(agent: AgentAdapter, purpose: Purpose): UsageError {
  if (purpose === 'login') {
    return hostLoginOnly(agent);
  }

  if (purpose === 'profile') {
    return new UsageError(
      '--profile selects a host-managed login. Choose a --provider and --mode listed with ' +
        `access masked by abx auth status ${agent.id}.`,
    );
  }

  return new UsageError(
    `No available ${agent.id} mode matches. Choose --provider, --mode and --access from ` +
      `abx auth status ${agent.id}.`,
  );
}

/**
 * Builds the `UsageError` directing users to masked host-managed modes for `abx auth login`.
 */
function hostLoginOnly(agent: AgentAdapter): UsageError {
  return new UsageError(
    `abx auth login signs into host-managed logins. Choose a --provider and --mode listed with ` +
      `access masked by abx auth status ${agent.id}, or use abx auth set for other modes.`,
  );
}
