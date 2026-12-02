import type { AgentAdapter, AgentAuthMode, AgentName } from '@agent-box/agent-api';

import { connectorsActive } from '@agent-box/agent-api';

import { AuthError } from './errors.ts';
import { parseSecretReference } from './references.ts';

/**
 * Allowed syntax for profile directory names: 1-64 lowercase alphanumerics, `_`, or `-`, starting
 * with a lowercase letter or digit.
 */
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/**
 * URI scheme prefix for host-managed connected-application login references.
 */
const LOGIN_SCHEME = 'host-login://';

/**
 * Allowed characters and length (1-256) for decoded host-login account identifiers.
 */
const ACCOUNT = /^[A-Za-z0-9_.:@-]{1,256}$/u;

/**
 * Identifies where the reusable credential resides and which process renews it.
 */
export type AuthAccess = 'masked' | 'global' | 'local';

/**
 * Accepts only the three credential exposure choices. Throws `invalid-access` for anything else.
 */
export const parseAccess = (value: string): AuthAccess => {
  if (value === 'masked' || value === 'global' || value === 'local') {
    return value;
  }

  throw new AuthError('invalid-access', 'Access must be masked, global or local.');
};

/**
 * Derives the access choice for old and new host-owned source references.
 */
export const selectionAccess = (from: string): AuthAccess => {
  if (from === 'native://global') {
    return 'global';
  }

  return from === 'native://guest' ? 'local' : 'masked';
};

/**
 * Finds the routes an adapter actually implements for the chosen exposure.
 */
export const supportsAccess = (mode: AgentAuthMode, access: AuthAccess): boolean => {
  if (mode.kind === 'native-login') {
    return access === 'local' || (access === 'global' && mode.guestProfile !== undefined);
  }

  return access === 'masked';
};

/**
 * Returns a safe component for both native Mac profiles and portable guest profiles.
 */
export const validateProfileName = (name: string): string => {
  if (!PROFILE.test(name)) {
    throw new Error(
      'Profile names must start with a lowercase letter or digit and use up to 64 lowercase ' +
        'letters, digits, underscores or hyphens.',
    );
  }

  return name;
};

/**
 * Identifies a host-managed connected application and its selected account. `client` is the agent
 * whose native host client owns the login.
 */
export type LoginReference = {
  /**
   * Built-in agent name whose native host client owns the login.
   */
  readonly client: AgentName;

  /**
   * Host profile slot name validated against `PROFILE`.
   */
  readonly profile: string;

  /**
   * Decoded account identifier reported by the native host client.
   */
  readonly account: string;
};

/**
 * A host-owned selector, persisted without any credential value.
 */
export type AgentSelection = {
  /**
   * Built-in agent adapter this selection applies to.
   */
  readonly agent: AgentName;

  /**
   * Upstream model provider name matching one of the adapter's auth modes.
   */
  readonly provider: string;

  /**
   * Mode identifier within the provider, matching `AgentAuthMode.mode`.
   */
  readonly mode: string;

  /**
   * Source URI naming the secret provider, host login, or native login scope.
   */
  readonly from: string;
};

/**
 * Constructs a reference only from the identity returned by the native login client.
 */
export const loginReference = ({ client, profile, account }: LoginReference): string => {
  if (!PROFILE.test(profile) || !ACCOUNT.test(account)) {
    throw new Error('Invalid host login profile or account.');
  }

  return `${LOGIN_SCHEME}${client}/${profile}/${encodeURIComponent(account)}`;
};

/**
 * Validates both the connected app and the selected account.
 */
export const parseLoginReference = (mode: AgentAuthMode, from: string): LoginReference => {
  if (mode.kind !== 'host-login' || !from.startsWith(LOGIN_SCHEME)) {
    throw unexpectedLoginReference();
  }

  const [client, profile, encoded, ...extra] = from.slice(LOGIN_SCHEME.length).split('/');
  if (client !== mode.client.agent || !profile || !encoded || extra.length) {
    throw unexpectedLoginReference();
  }

  const reference = { client: mode.client.agent, profile, account: decodeAccount(encoded) };
  if (loginReference(reference) !== from) {
    throw invalidLoginReference();
  }

  return reference;
};

/**
 * Builds the error thrown when a login reference has the wrong scheme, client, or segment count.
 */
const unexpectedLoginReference = (): Error =>
  new Error('Expected a host login reference for the selected agent.');

/**
 * Builds the error thrown when a login reference fails percent-decoding or canonical
 * round-tripping.
 */
const invalidLoginReference = (): Error => new Error('Invalid host login reference.');

/**
 * Percent-decodes the account segment of a `host-login://` URI, throwing `invalidLoginReference` on
 * malformed escape sequences.
 */
const decodeAccount = (encoded: string): string => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw invalidLoginReference();
  }
};

/**
 * Checks the declared source while reading config or restoring box state.
 */
export const selectedMode = (
  entry: AgentSelection,
  adapter: AgentAdapter | undefined,
): AgentAuthMode => {
  const access = selectionAccess(entry.from);
  const mode = adapter?.authModes.find(
    (candidate) =>
      candidate.provider === entry.provider &&
      candidate.mode === entry.mode &&
      supportsAccess(candidate, access),
  );
  if (!mode || adapter?.id !== entry.agent) {
    throw new Error('Unrecognized stored agent auth mode.');
  }

  switch (mode.kind) {
    case 'host-login':
      parseLoginReference(mode, entry.from);
      break;
    case 'unsupported':
    case 'credential':
      parseSecretReference(entry.from);
      break;
    case 'native-login':
      break;
  }

  return mode;
};

/**
 * Merges defined environment maps left-to-right into a fresh mutable dictionary.
 */
const mergeEnvironments = (
  ...sources: ReadonlyArray<Readonly<Record<string, string>> | undefined>
): Record<string, string> => {
  const entries: Array<[string, string]> = [];
  for (const source of sources) {
    if (source !== undefined) {
      entries.push(...Object.entries(source));
    }
  }

  return Object.fromEntries(entries);
};

/**
 * The environment of an agent launched without a saved selection. No mode means account connectors
 * cannot take effect, so it always keeps them unloaded.
 */
export const baseEnvironment = (agent: AgentAdapter): Record<string, string> => {
  return mergeEnvironments(agent.environment, agent.connectors?.disabledEnvironment);
};

/**
 * The environment that keeps an agent's account connectors unloaded, or nothing when they take
 * effect (see `connectorsActive`) or the agent offers none.
 */
const connectorEnvironment = (
  agent: AgentAdapter,
  mode: AgentAuthMode,
  connectors: boolean,
): Readonly<Record<string, string>> | undefined => {
  return connectorsActive(agent, mode, connectors)
    ? undefined
    : agent.connectors?.disabledEnvironment;
};

/**
 * Builds the environment consumed by the guest adapter. Never resolves a bearer. `connectors` is
 * the box's opt-in for account connectors; it changes the environment only for modes that can use
 * them.
 */
export const guestEnvironment = (
  agent: AgentAdapter,
  mode: AgentAuthMode,
  entry: AgentSelection,
  connectors = false,
): Record<string, string> => {
  const base = mergeEnvironments(agent.environment, connectorEnvironment(agent, mode, connectors));
  if (mode.kind === 'unsupported') {
    return base;
  }

  if (mode.kind !== 'host-login' || mode.loginEnvironment === undefined) {
    return mergeEnvironments(base, mode.environment);
  }

  const login = parseLoginReference(mode, entry.from);
  return mergeEnvironments(base, mode.environment, mode.loginEnvironment(login));
};
