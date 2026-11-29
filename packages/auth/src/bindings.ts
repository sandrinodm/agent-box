import type { AgentAdapter, AgentCredential, AgentName, BoundAuthMode } from '@agent-box/agent-api';
import type { NetworkMode } from '@agent-box/network';

import type { ProviderRuntime } from './provider-command.ts';
import type { SecretReference } from './references.ts';
import type { AgentSelection, LoginReference } from './selection.ts';

import { AuthError } from './errors.ts';
import { resolveSecrets } from './providers.ts';
import { parseSecretReference } from './references.ts';
import { parseLoginReference, selectedMode } from './selection.ts';

/**
 * A selected binding. Pass only name, env and host to smolvm's create arguments.
 */
export type CredentialBinding = AgentCredential & {
  readonly agent: AgentName;
  readonly reference: SecretReference | (LoginReference & { kind: 'host-login' });
};

/**
 * Decides whether verification evidence admits a host credential for an agent's mode.
 */
export type CredentialAdmission = (agent: AgentAdapter, mode: BoundAuthMode) => boolean;

/**
 * Plans bindings for the selected agents after checking mode support and policy conflicts. Guest
 * logins need no binding and are skipped. Throws when a selection is unsupported, is refused by
 * `admits`, needs networking that is off, or shares an endpoint, variable or name with another.
 */
export const selectCredentialBindings = (
  agents: ReadonlyArray<AgentAdapter>,
  network: NetworkMode,
  selections: ReadonlyArray<AgentSelection>,
  admits: CredentialAdmission,
): Array<CredentialBinding> => {
  const bindings: Array<CredentialBinding> = [];
  for (const agent of agents) {
    const selection = selections.find((entry) => entry.agent === agent.id);
    if (selection === undefined) {
      continue;
    }

    if (network === 'off') {
      throw new Error('Selected agent authentication requires restricted networking.');
    }

    const mode = selectedMode(selection, agent);
    if (mode.kind === 'native-login') {
      continue;
    }

    if (mode.kind === 'unsupported' || !admits(agent, mode)) {
      throw unavailable(agent);
    }

    const { credential } = mode;
    if (bindings.some((binding) => conflicts(binding, credential))) {
      throw new Error('Selected agents have conflicting credential authority. Use separate boxes.');
    }

    const reference =
      mode.kind === 'host-login'
        ? { kind: 'host-login' as const, ...parseLoginReference(mode, selection.from) }
        : parseSecretReference(selection.from);
    bindings.push({
      agent: agent.id,
      name: credential.name,
      env: credential.env,
      host: credential.host,
      reference,
    });
  }

  return bindings;
};

/**
 * Resolves secret values for the backend start environment. Call it only after the machine's
 * network policy and the provider route have been verified. Throws when a host login is bound
 * without a token resolver or a provider returns fewer values than requested.
 */
export const resolveCredentialEnvironment = (
  bindings: ReadonlyArray<CredentialBinding>,
  options: {
    readonly runtime?: ProviderRuntime | undefined;
    readonly resolveHostToken?: (reference: LoginReference) => string;
  } = {},
): Record<string, string> => {
  const entries = new Map<string, string>();
  if (bindings.length === 0) {
    return Object.fromEntries(entries);
  }

  const statics: Array<{ env: string; reference: SecretReference }> = [];
  for (const { env, reference } of bindings) {
    if (reference.kind === 'host-login') {
      if (!options.resolveHostToken) {
        throw new Error('Host login requires a verified box context.');
      }

      entries.set(env, options.resolveHostToken(reference));
    } else {
      statics.push({ env, reference });
    }
  }

  const values = resolveSecrets(
    statics.map((binding) => binding.reference),
    options.runtime,
  );
  for (const [index, binding] of statics.entries()) {
    const value = values[index];
    if (value === undefined) {
      throw new Error('Incomplete credential resolution.');
    }

    entries.set(binding.env, value);
  }

  return Object.fromEntries(entries);
};

/**
 * Builds an `AuthError` with code `'auth-unavailable'` when an agent's selected mode is unsupported
 * or refused by verification admission.
 */
const unavailable = (agent: AgentAdapter): Error => {
  return new AuthError('auth-unavailable', `${agent.id} authentication is unavailable.`, agent.id);
};

/**
 * Reports whether a planned binding shares an upstream host, environment variable, or credential
 * name with another credential, which would collide inside one box.
 */
const conflicts = (left: CredentialBinding, right: AgentCredential): boolean => {
  return left.host === right.host || left.env === right.env || left.name === right.name;
};
