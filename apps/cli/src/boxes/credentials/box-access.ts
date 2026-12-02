import type { AgentAdapter } from '@agent-box/agent-api';
import type { AgentSelection, AuthAccess } from '@agent-box/auth';

import {
  baseEnvironment,
  guestEnvironment,
  loginReference,
  parseLoginReference,
  selectedMode,
  selectionAccess,
  supportsAccess,
} from '@agent-box/auth';

import type { Host } from '../host.ts';
import type { Box } from '../state.ts';

import { storedAuthMode } from '../../agents.ts';
import { selectHostProfile } from '../../auth/host-login/profiles.ts';
import { CliError } from '../../output/cli-error.ts';

/**
 * Explicit credential access flags supplied when creating or launching a box.
 */
type Options = {
  /**
   * Primary agent being launched, or `undefined` when no agent was chosen.
   */
  primary: AgentAdapter | undefined;

  /**
   * Requested credential access mode (`masked`, `local`, or `global`) overriding the default.
   */
  access?: AuthAccess | undefined;

  /**
   * Named host login profile (for masked host logins) or shared guest login profile (for global).
   */
  loginProfile?: string | undefined;
};

/**
 * Resolved per-agent authentication selections and optional shared guest profile for a new box.
 */
type SelectedBoxAccess = {
  /**
   * Credential selections to persist in the box state.
   */
  auth: Array<AgentSelection>;

  /**
   * Shared guest login profile name when global native access is selected.
   */
  profile?: string;
};

/**
 * Host services required to look up and bind a named host login profile.
 */
type ProfileHost = Pick<Host, 'home' | 'lock' | 'target'>;

/**
 * Reconstructs the access boundary for a persisted selection. A box that holds a shared guest login
 * profile always has global access.
 */
export const boxAccess = (box: Box, entry: AgentSelection): AuthAccess =>
  box.loginProfile ? 'global' : selectionAccess(entry.from);

/**
 * Describes each credential selection of a box as `agent/provider access[/profile]`, naming the
 * host login profile or the shared guest login profile when one applies.
 */
export const describeBoxAccess = (box: Box): Array<string> =>
  (box.auth ?? []).map((entry) => {
    const mode = storedAuthMode(entry);
    const profile =
      mode.kind === 'host-login' ? parseLoginReference(mode, entry.from).profile : box.loginProfile;
    const route = `${entry.agent}/${entry.provider} ${boxAccess(box, entry)}`;
    return profile ? `${route}/${profile}` : route;
  });

/**
 * The guest environment of an agent in a box: its saved selection's environment with the box's
 * connector choice, or its base environment without a selection. Undefined without an agent.
 */
export const boxEnvironment = (
  box: Box,
  agent: AgentAdapter | undefined,
): Record<string, string> | undefined => {
  if (agent === undefined) {
    return undefined;
  }

  const entry = box.auth?.find((selection) => selection.agent === agent.id);
  if (entry === undefined) {
    return baseEnvironment(agent);
  }

  const connectors = box.connectors?.includes(agent.id) ?? false;
  return guestEnvironment(agent, selectedMode(entry, agent), entry, connectors);
};

/**
 * Resolves explicit launch options before persisting the box or releasing a credential.
 */
export const selectBoxAccess = (
  entries: Array<AgentSelection>,
  options: Options,
  host: ProfileHost,
): SelectedBoxAccess => {
  const { primary, access, loginProfile } = options;
  if (!primary || (!access && !loginProfile)) {
    if (entries.some((entry) => selectionAccess(entry.from) === 'global')) {
      throw missingProfile();
    }

    return { auth: entries };
  }

  const current = entries.find((entry) => entry.agent === primary.id);
  const requested =
    access ?? (current && selectionAccess(current.from) === 'masked' ? 'masked' : 'global');
  if (requested === 'masked') {
    return selectMaskedAccess(entries, primary, loginProfile, host);
  }

  return selectNativeAccess(entries, primary, requested, loginProfile);
};

/**
 * Validates masked access for the primary agent and rewrites its login reference when a specific
 * host login profile was requested.
 */
const selectMaskedAccess = (
  entries: Array<AgentSelection>,
  primary: AgentAdapter,
  loginProfile: string | undefined,
  host: ProfileHost,
): SelectedBoxAccess => {
  const current = entries.find((entry) => entry.agent === primary.id);
  if (!current || selectionAccess(current.from) !== 'masked') {
    throw new Error('Configure a masked login or secret reference before creating this box.');
  }

  if (!loginProfile) {
    return { auth: entries };
  }

  const mode = selectedMode(current, primary);
  if (mode.kind !== 'host-login') {
    throw new Error(
      'A masked API key or token uses its configured secret reference. ' +
        'Select a profile for a host login.',
    );
  }

  const client = mode.client.agent;
  const { account } = selectHostProfile({ ...host, client, profile: loginProfile });
  const from = loginReference({ client, profile: loginProfile, account });
  return {
    auth: entries.map((entry) => (entry.agent === primary.id ? { ...entry, from } : entry)),
  };
};

/**
 * Resolves a local or global native guest login selection for the primary agent, enforcing profile
 * requirements and checking that a single matching auth mode exists.
 */
const selectNativeAccess = (
  entries: Array<AgentSelection>,
  primary: AgentAdapter,
  requested: 'local' | 'global',
  loginProfile: string | undefined,
): SelectedBoxAccess => {
  if (requested === 'local' && loginProfile) {
    throw new Error('A local login belongs to one box and cannot select a named profile.');
  }

  if (requested === 'global' && !loginProfile) {
    throw missingProfile();
  }

  const current = entries.find((entry) => entry.agent === primary.id);
  const modes = primary.authModes.filter(
    (mode) =>
      mode.kind !== 'unsupported' &&
      supportsAccess(mode, requested) &&
      (!current || (mode.mode === current.mode && mode.provider === current.provider)),
  );
  const mode = modes[0];
  if (!mode || modes.length !== 1) {
    throw new Error(
      'Select an available guest login method with abx auth set ' + primary.id + ' first.',
    );
  }

  const from = requested === 'global' ? 'native://global' : 'native://guest';
  const auth = entries.filter((entry) => entry.agent !== primary.id);
  auth.push({ agent: primary.id, provider: mode.provider, mode: mode.mode, from });
  return loginProfile ? { auth, profile: loginProfile } : { auth };
};

/**
 * Repeated flags on an existing box can confirm its identity, never switch it.
 */
export const assertBoxAccess = (box: Box, options: Options): void => {
  if (!options.access && !options.loginProfile) {
    return;
  }

  const entry = box.auth?.find((item) => item.agent === options.primary?.id);
  if (!entry || (options.access && boxAccess(box, entry) !== options.access)) {
    throw new CliError('fixed-option', 'Credential access is fixed when a box is created.');
  }

  if (options.loginProfile && options.loginProfile !== box.loginProfile) {
    assertHostProfile(entry, options.loginProfile);
  }
};

/**
 * Verifies that a persisted selection is a host login referencing the requested profile name.
 * Throws a `fixed-option` `CliError` when the profile differs or the selection is not a host
 * login.
 */
const assertHostProfile = (entry: AgentSelection, name: string): void => {
  const mode = storedAuthMode(entry);
  if (mode.kind !== 'host-login' || parseLoginReference(mode, entry.from).profile !== name) {
    throw new CliError(
      'fixed-option',
      'The requested profile differs from the selected credential source.',
    );
  }
};

/**
 * Builds the error reported when global guest access is requested without `--auth-profile`.
 */
const missingProfile = (): Error =>
  new Error('Global access requires --auth-profile NAME when creating a box.');
