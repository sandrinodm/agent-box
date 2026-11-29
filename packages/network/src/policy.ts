import type { MachineBinding, MachineNetworkSpec } from '@agent-box/smolvm';

import { DENY_CIDRS } from './rules.ts';

/**
 * Multi-label lowercase DNS hostname pattern rejecting IP literals, wildcards, ports, and paths.
 */
const HOST_PATTERN = /^(?:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * Allowed identifier syntax for a smolvm credential binding name passed to `--credential`.
 */
const BINDING_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/u;

/**
 * Allowed POSIX uppercase environment variable name exposed inside the guest for a binding handle.
 */
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/u;

/**
 * RFC 1035 upper bound on total DNS hostname length in ASCII characters.
 */
const MAX_HOST_CHARS = 253;

/**
 * The only supported egress modes. A restricted policy must include an exact hostname.
 */
export type NetworkMode = 'off' | 'restricted';

/**
 * Validated, host-owned network settings saved with each box.
 */
export type NetworkPolicy = {
  /**
   * Whether the guest has no network interface (`off`) or allow-listed HTTPS egress (`restricted`).
   */
  readonly mode: NetworkMode;

  /**
   * Sorted, lowercase, deduplicated exact DNS hostnames the guest may reach; empty when `mode` is
   * `off`.
   */
  readonly hosts: ReadonlyArray<string>;
};

/**
 * Produces a normalized policy and rejects unrestricted, empty or invalid host lists.
 */
export const networkPolicy = (mode: NetworkMode, hosts: ReadonlyArray<string>): NetworkPolicy => {
  const normalized = hosts.map(normalizeHost);
  const unique = [...new Set(normalized)].toSorted();
  if (mode === 'off' && unique.length > 0) {
    throw new Error('An offline box cannot have allowed hosts.');
  }

  if (mode === 'restricted' && unique.length === 0) {
    throw new Error('Restricted networking requires at least one exact hostname.');
  }

  return { mode, hosts: unique };
};

/**
 * Builds the network part of a machine spec from a policy and its credential bindings. The policy
 * is validated again, and every restricted machine gets the full list of denied ranges. Throws when
 * an offline policy has bindings, a binding's endpoint is not an allowed host, or a binding name or
 * variable is malformed.
 */
export const machineNetwork = (
  policy: NetworkPolicy,
  bindings: ReadonlyArray<MachineBinding> = [],
): MachineNetworkSpec => {
  const { mode, hosts } = networkPolicy(policy.mode, policy.hosts);
  if (mode === 'off') {
    if (bindings.length > 0) {
      throw new Error('An offline box cannot have credential bindings.');
    }

    return { mode: 'off' };
  }

  return {
    mode: 'restricted',
    hosts,
    deniedCidrs: DENY_CIDRS,
    credentials: bindings.map((binding) => checkedBinding(binding, hosts)),
  };
};

/**
 * Lowercases a DNS hostname and throws if it exceeds `MAX_HOST_CHARS` or violates `HOST_PATTERN`.
 */
const normalizeHost = (value: string): string => {
  const host = value.toLowerCase();
  if (host.length > MAX_HOST_CHARS || !HOST_PATTERN.test(host)) {
    throw new Error('Allowed hosts must be exact DNS names without ports, paths, or wildcards.');
  }

  return host;
};

/**
 * Validates a credential binding against the normalized allow list and identifier patterns,
 * returning a copy with its endpoint host lowercased.
 */
const checkedBinding = (binding: MachineBinding, hosts: ReadonlyArray<string>): MachineBinding => {
  const host = normalizeHost(binding.host);
  if (!hosts.includes(host)) {
    throw new Error('Credential endpoint is missing from the allowed hosts.');
  }

  if (!BINDING_NAME_PATTERN.test(binding.name) || !ENV_NAME_PATTERN.test(binding.env)) {
    throw new Error('Invalid credential binding name or environment variable.');
  }

  return { name: binding.name, env: binding.env, host };
};
