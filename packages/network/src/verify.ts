import type {
  MachineBinding,
  MachineMount,
  MachineNetwork,
  MachineStatus,
  Smolvm,
} from '@agent-box/smolvm';

import { exactHostPattern, RESTRICTED_NETWORK_BACKEND } from '@agent-box/smolvm';

import type { NetworkMode, NetworkPolicy } from './policy.ts';

import { DENY_CIDRS, IPV4_MAPPED_IPV6 } from './rules.ts';

/**
 * Dotted IPv4-mapped IPv6 notation that smolvm writes back in place of `IPV4_MAPPED_IPV6`.
 */
const SMOLVM_IPV4_MAPPED_IPV6 = '::ffff:0.0.0.0/96';

/**
 * What a box was created with and must still match: its network policy, credential bindings and
 * host mounts.
 */
export type ExpectedMachine = {
  /**
   * Network mode and allowed hosts recorded for the box.
   */
  readonly policy: NetworkPolicy;

  /**
   * Credential bindings the machine must carry, and no others.
   */
  readonly bindings: ReadonlyArray<MachineBinding>;

  /**
   * Host directories the machine must share read-write, and no others.
   */
  readonly mounts: ReadonlyArray<MachineMount>;
};

/**
 * Confirms the policy and mount/port exposure reported by the pinned backend. The machine must
 * share exactly `mounts`, each read-write, in every place smolvm records it, and nothing else.
 */
export const verifyNetwork = (
  backend: Pick<Smolvm, 'networkEvidence'>,
  status: MachineStatus,
  { policy, bindings, mounts }: ExpectedMachine,
): void => {
  const expected = policy.mode === 'restricted';
  if (
    status.network !== expected ||
    !sameHosts(status.hosts, policy.hosts) ||
    status.additionalEgress
  ) {
    throw policyMismatch();
  }

  verifyNetworkEvidence(backend, status, policy, mounts);

  const actualBindings = status.credentials.map((credential) => {
    const [host] = credential.hosts;
    if (!host || credential.hosts.length !== 1 || credential.extraAuthority) {
      throw new Error('The machine has a credential binding with unexpected authority.');
    }

    return { name: credential.name, env: credential.env, host };
  });
  assertBindings(actualBindings, bindings);

  if (status.ports !== 0 || status.hostAttachments) {
    throw unexpectedAttachments();
  }

  const shares = status.sharedFolders.filter((share) => share.mode === 'rw');
  if (
    status.mounts !== mounts.length ||
    shares.length !== status.sharedFolders.length ||
    !sameMounts(
      shares.map(({ host, guest }) => ({ host, guest })),
      mounts,
    )
  ) {
    throw unexpectedMounts();
  }
};

/**
 * Ensures each observed binding matches the recorded name, guest variable and one endpoint.
 */
export const assertBindings = (
  actual: ReadonlyArray<MachineBinding>,
  expected: ReadonlyArray<MachineBinding>,
): void => {
  const actualKeys = actual.map(bindingKey).toSorted();
  const expectedKeys = expected.map(bindingKey).toSorted();
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new Error('Credential bindings differ from the recorded box policy.');
  }
};

/**
 * Reads the backend's configured database record and, when the machine is running, its active
 * launch config, failing if either diverges from `policy` or `mounts`.
 */
const verifyNetworkEvidence = (
  backend: Pick<Smolvm, 'networkEvidence'>,
  status: MachineStatus,
  policy: NetworkPolicy,
  mounts: ReadonlyArray<MachineMount>,
): void => {
  const { configured, running } = backend.networkEvidence(status);
  if (!sameHosts(configured.hosts, policy.hosts)) {
    throw policyMismatch();
  }

  assertNetworkRules(configured, policy.mode, mounts);
  if (status.state === 'running') {
    if (running === undefined) {
      throw new Error('Could not verify the running smolvm network policy.');
    }

    assertNetworkRules(running, policy.mode, mounts);
  }
};

/**
 * Asserts that one evidence snapshot matches the expected egress mode, denied CIDRs, network
 * backend, mount list, and absence of extra host attachments.
 */
const assertNetworkRules = (
  observed: MachineNetwork,
  mode: NetworkMode,
  mounts: ReadonlyArray<MachineMount>,
): void => {
  const expected = mode === 'restricted';
  if (observed.network !== expected || observed.additionalEgress) {
    throw policyMismatch();
  }

  if (observed.hostAttachments) {
    throw unexpectedAttachments();
  }

  if (!sameMounts(observed.mounts, mounts)) {
    throw unexpectedMounts();
  }

  if (
    expected &&
    (observed.backend !== RESTRICTED_NETWORK_BACKEND || !hasExactDenies(observed.deniedCidrs))
  ) {
    throw policyMismatch();
  }
};

/**
 * Returns true when `deniedCidrs` contains the exact `DENY_CIDRS` set after normalizing smolvm's
 * IPv4-mapped IPv6 spelling.
 */
const hasExactDenies = (deniedCidrs: ReadonlyArray<string>): boolean => {
  // smolvm normalizes the IPv4-mapped range to dotted IPv4 notation.
  const observed = new Set(
    deniedCidrs.map((range) => (range === SMOLVM_IPV4_MAPPED_IPV6 ? IPV4_MAPPED_IPV6 : range)),
  );
  return observed.size === DENY_CIDRS.length && DENY_CIDRS.every((range) => observed.has(range));
};

/**
 * Builds the error thrown when observed egress settings diverge from the box's recorded policy.
 */
const policyMismatch = (): Error =>
  new Error('The machine network policy differs from the recorded box policy.');

/**
 * Builds the error thrown when unexpected host attachments or published ports are present.
 */
const unexpectedAttachments = (): Error =>
  new Error('The machine has host mounts or published ports.');

/**
 * Builds the error thrown when the machine's read-write shares do not match the expected mounts.
 */
const unexpectedMounts = (): Error =>
  new Error('The machine host mounts differ from the recorded box policy.');

/**
 * Compares observed read-write shares against the expected mount list, enforcing the single-share
 * upper bound.
 */
const sameMounts = (
  actual: ReadonlyArray<Pick<MachineMount, 'host' | 'guest'>>,
  expected: ReadonlyArray<MachineMount>,
): boolean => {
  return (
    expected.length <= 1 &&
    actual.length === expected.length &&
    actual.every((mount, index) => {
      const target = expected[index];
      return target !== undefined && mount.host === target.host && mount.guest === target.guest;
    })
  );
};

/**
 * Serializes a credential binding tuple into a collision-free key for order-independent comparison.
 */
const bindingKey = (binding: MachineBinding): string => {
  return JSON.stringify([binding.name, binding.env, binding.host]);
};

/**
 * Compares smolvm's reported host patterns (`=host`) against the sorted allow-listed hostnames.
 */
const sameHosts = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => {
  const sorted = left.toSorted();
  const expected = right.map(exactHostPattern);
  return (
    sorted.length === expected.length && sorted.every((host, index) => host === expected[index])
  );
};
