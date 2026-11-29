import type { AuthProbe, BoundAuthMode } from '@agent-box/agent-api';
import type { VerifiedImage } from '@agent-box/images';
import type { NetworkPolicy } from '@agent-box/network';
import type { MachineBinding, MachineSize, MachineStatus, Smolvm, Vm } from '@agent-box/smolvm';

import { credentialHandlePattern, GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';
import { checkPack } from '@agent-box/images';
import { machineNetwork } from '@agent-box/network';
import { SMALL_MACHINE_SIZE } from '@agent-box/smolvm';
import { randomUUID } from 'node:crypto';

import { notice } from '../../output/terminal.ts';
import { verifyPolicy } from '../../policy.ts';

/**
 * VM label key recording the host-assigned probe name so inspection and deletion reject replaced
 * VMs.
 */
const OWNERSHIP_LABEL = 'agent-box.auth-verification';

/**
 * VM resource size for probe machines; agent CLIs need more memory for a model turn than image
 * builds.
 */
const PROBE_MACHINE_SIZE = {
  ...SMALL_MACHINE_SIZE,
  /**
   * Memory allocation in MiB granted to each disposable verification VM.
   */
  memoryMib: 2048,
};

/**
 * Prefix for synthetic placeholder credentials used to confirm provider rejection before live
 * secrets are resolved.
 */
const INVALID_CREDENTIAL_PREFIX = 'abx-invalid-';

/**
 * Guest `timeout` command prefix bounding each model probe turn to 90 seconds with a 5-second
 * SIGKILL grace period.
 */
const TIMEOUT = ['timeout', '--kill-after=5s', '90s'];

/**
 * Matches any host-injected credential placeholder handle printed by the guest environment.
 */
const CREDENTIAL_HANDLE = new RegExp(credentialHandlePattern(), 'u');

/**
 * Case-insensitive regex fragments recognizing authentication rejection diagnostics in agent CLI
 * output.
 */
const AUTH_FAILURE_WORDS = [
  '401',
  '403',
  'unauthenticated',
  'unauthorized',
  'forbidden',
  'authentication failed',
  'invalid[_ -]?(api[_ -]?)?key',
  'invalid[_ -]?token',
  'api key not valid',
  'api_key_invalid',
];

/**
 * Combined regex confirming that a rejected probe turn failed for authentication reasons rather
 * than another error.
 */
const AUTH_FAILURE = new RegExp(`\\b(${AUTH_FAILURE_WORDS.join('|')})\\b`, 'i');

/**
 * Whitespace delimiter used when splitting `--version` output tokens to check the pinned agent
 * version.
 */
const VERSION_SEPARATOR = /\s+/u;

/**
 * Guest command that fails when DNS, the metadata address or direct IPv6 egress is reachable.
 */
export const EGRESS_DENY_COMMAND: ReadonlyArray<string> = guestCommand(
  'verify-egress',
  { blockedHost: 'example.org', metadataHost: '169.254.169.254', metadataPort: 80 },
  { timeout: '15s' },
);

/**
 * The egress policy and credential bindings a probe machine must show whenever it is inspected.
 */
export type ProbePolicy = {
  /**
   * Restricted network egress policy that must stay attached to the probe machine.
   */
  policy: NetworkPolicy;

  /**
   * Host-injected credential bindings expected on the probe machine, or empty after revocation.
   */
  bindings: Array<MachineBinding>;
};

/**
 * The template image, size and policy of a disposable verification machine.
 */
export type ProbeMachineSpec = ProbePolicy & {
  image: string;
  size: MachineSize;
};

/**
 * Credential-bound auth mode paired with its non-optional live probe definition.
 */
export type ProbedRoute = {
  /**
   * Selected credential-bound authentication mode being verified.
   */
  readonly mode: BoundAuthMode;

  /**
   * Model turn probe arguments and output validator for `mode`.
   */
  readonly probe: AuthProbe;
};

/**
 * Fully resolved execution parameters shared across all disposable probe machines in one
 * verification run.
 */
export type ProbePlan = ProbedRoute & {
  /**
   * VM backend used to create, start, inspect and delete disposable probe machines.
   */
  backend: Smolvm;

  /**
   * Verified base template image whose pack digest is re-checked before booting each probe machine.
   */
  image: VerifiedImage;

  /**
   * Guest path to the pinned agent CLI binary executed for `--version` and model probe turns.
   */
  executable: string;

  /**
   * Expected agent CLI version string that must appear in `--version` output.
   */
  pinnedVersion: string;

  /**
   * Guest environment variables supplied to the agent CLI during probe execution.
   */
  env: Record<string, string>;

  /**
   * Host credential binding definition expected on each probe machine.
   */
  binding: MachineBinding;

  /**
   * Restricted network policy and credential bindings verified on every probe machine inspection.
   */
  expected: ProbePolicy;
};

/**
 * Controls expected outcome and guest environment reuse for a single model probe turn.
 */
type TurnOptions = {
  /**
   * Whether the model turn must succeed, or must fail with an authentication error.
   */
  accepted: boolean;

  /**
   * Environment kept from an earlier turn. Guest preparation is skipped when it is set.
   */
  retained?: Record<string, string>;
};

/**
 * Creates a disposable machine labelled with its own name and verifies its policy before any
 * credential reaches it. Throws if creation or the policy check fails.
 */
export const createProbeMachine = (backend: Smolvm, name: string, spec: ProbeMachineSpec): void => {
  backend.create(name, {
    source: { from: spec.image },
    size: spec.size,
    labels: { [OWNERSHIP_LABEL]: name },
    network: machineNetwork(spec.policy, spec.bindings),
  });
  verifyProbeMachine(backend, name, spec);
};

/**
 * Confirms ownership of a probe machine and that its live policy still matches. Returns its status.
 */
export const verifyProbeMachine = (
  backend: Smolvm,
  name: string,
  expected: ProbePolicy,
): MachineStatus => {
  const status = ownedMachine(backend, name);
  verifyPolicy(backend, status, {
    policy: expected.policy,
    bindings: expected.bindings,
    mounts: [],
  });
  return status;
};

/**
 * Confirms ownership before inspecting a probe VM or changing its credentials.
 */
export const ownedMachine = (backend: Smolvm, name: string): MachineStatus => {
  const status = backend.status(name);
  if (status?.name !== name || status.labels[OWNERSHIP_LABEL] !== name) {
    throw new Error('Cannot establish ownership of the verification machine.');
  }

  return status;
};

/**
 * Removes the disposable machine only while its host-created identity still matches. A machine that
 * is already gone is not an error.
 */
export const removeVerificationMachine = (backend: Smolvm, name: string): void => {
  const status = backend.status(name);
  if (status === undefined) {
    return;
  }

  if (status.name !== name || status.labels[OWNERSHIP_LABEL] !== name) {
    throw new Error('The verification machine changed identity. Its disk was preserved.');
  }

  backend.delete(name);
};

/**
 * Creates one probe machine, proves a made-up credential is rejected by the provider while egress
 * stays denied, and leaves the machine stopped so no live secret meets an unverified guest.
 */
export const rejectDummyCredential = (plan: ProbePlan, name: string): void => {
  const { backend, binding, executable, expected } = plan;
  const guest = { env: plan.env, cwd: GUEST_HOME };
  checkPack(plan.image.path, plan.image.digest);
  createProbeMachine(backend, name, {
    ...expected,
    image: plan.image.path,
    size: PROBE_MACHINE_SIZE,
  });
  const vm = backend.machine(name);
  vm.start({ [binding.env]: INVALID_CREDENTIAL_PREFIX + randomUUID() });
  verifyProbeMachine(backend, name, expected);
  const version = vm.exec([executable, '--version'], guest);
  const parts = version.stdout.trim().split(VERSION_SEPARATOR);
  const pinned = parts.some(
    (part) => part === plan.pinnedVersion || part === 'v' + plan.pinnedVersion,
  );
  if (
    version.code !== 0 ||
    !pinned ||
    !hasBindingHandle(vm, binding) ||
    vm.exec(EGRESS_DENY_COMMAND, guest).code !== 0
  ) {
    throw new Error('The pinned agent, placeholder or restricted network failed verification.');
  }

  probeTurn(plan, vm, { accepted: false });
  vm.stop();
  const stopped = verifyProbeMachine(backend, name, expected);
  if (stopped.state !== 'stopped') {
    throw new Error('Verification machine must stop before resolving credentials.');
  }
};

/**
 * Restarts every probe machine with the resolved credential and requires a successful model turn.
 */
export const acceptLiveCredential = (
  plan: ProbePlan,
  names: ReadonlyArray<string>,
  values: Record<string, string>,
): void => {
  const { backend, expected } = plan;
  for (const name of names) {
    const vm = backend.machine(name);
    verifyProbeMachine(backend, name, expected);
    vm.start(values);
    verifyProbeMachine(backend, name, expected);
    probeTurn(plan, vm, { accepted: true });
  }
};

/**
 * Proves a host login can be replaced in place and revoked from one machine without affecting the
 * other: an invalid bearer fails, a rotated bearer works on both, and a removed binding fails even
 * when the guest keeps its credential handle.
 */
export const verifyRotation = (
  plan: ProbePlan,
  names: ReadonlyArray<string>,
  initial: Record<string, string>,
  renew: () => Record<string, string>,
): void => {
  const { backend, binding, expected } = plan;
  const [first, second] = names;
  if (!first || !second) {
    throw new Error('Independent revocation requires two verification machines.');
  }

  /**
   * Re-verifies probe ownership and policy, pushes `env` into the live credential binding, and
   * returns the VM handle.
   */
  const refresh = (name: string, env: Record<string, string>): Vm => {
    verifyProbeMachine(backend, name, expected);
    const vm = backend.machine(name);
    vm.refreshCredential(binding.name, env);
    return vm;
  };
  const firstVm = refresh(first, { [binding.env]: INVALID_CREDENTIAL_PREFIX + randomUUID() });
  probeTurn(plan, firstVm, { accepted: false });
  const rotated = renew();
  if (rotated[binding.env] === initial[binding.env]) {
    throw new Error('The host login returned the same bearer. Rotation remains unverified.');
  }

  for (const name of names) {
    probeTurn(plan, refresh(name, rotated), { accepted: true });
  }

  verifyProbeMachine(backend, first, expected);
  // Retain the handle so the final request exercises revocation independently of guest
  // environment changes.
  const saved = firstVm.exec(['printenv', binding.env], { cwd: GUEST_HOME });
  const handle = saved.stdout.trim();
  if (saved.code !== 0 || !CREDENTIAL_HANDLE.test(handle)) {
    throw new Error('The verification VM did not return the expected placeholder.');
  }

  firstVm.removeCredential(binding.name);
  verifyProbeMachine(backend, first, { policy: expected.policy, bindings: [] });
  probeTurn(plan, firstVm, { accepted: false, retained: { [binding.env]: handle } });
  verifyProbeMachine(backend, second, expected);
  probeTurn(plan, backend.machine(second), { accepted: true });
};

/**
 * Deletes every disposable verification VM created during the run and returns whether all removals
 * succeeded.
 */
export const removeProbeMachines = (backend: Smolvm, names: ReadonlyArray<string>): boolean => {
  let cleanupFailed = false;
  for (const name of names) {
    try {
      removeVerificationMachine(backend, name);
    } catch {
      cleanupFailed = true;
    }
  }

  if (cleanupFailed) {
    notice('Could not confirm cleanup of all verification machines.');
  }

  return !cleanupFailed;
};

/**
 * Requires the guest variable to hold the backend's handle for this binding, never a raw value.
 */
const hasBindingHandle = (vm: Vm, binding: MachineBinding): boolean => {
  const scope = binding.name.toUpperCase().replaceAll(/[^A-Z0-9]/gu, '_');
  const handle = new RegExp(credentialHandlePattern(scope), 'u');
  const result = vm.exec(['printenv', binding.env], { cwd: GUEST_HOME });
  return result.code === 0 && handle.test(result.stdout.trim());
};

/**
 * Runs one bounded model probe turn inside `vm`, optionally preparing the guest first, and asserts
 * either success or an authentication failure matching `AUTH_FAILURE`.
 */
const probeTurn = (plan: ProbePlan, vm: Vm, options: TurnOptions): void => {
  const { mode, probe, executable } = plan;
  const env = { ...plan.env, ...options.retained };
  const guest = { env, cwd: GUEST_HOME };
  const prepare = options.retained === undefined;
  if (prepare && mode.prepareGuest && vm.exec(mode.prepareGuest, guest).code !== 0) {
    throw new Error('Provider guest configuration failed.');
  }

  const result = vm.exec([...TIMEOUT, executable, ...(mode.guestArgs ?? []), ...probe.args], {
    ...guest,
    env: { ...env, ...probe.environment },
  });
  const success = result.code === 0 && probe.success(result.stdout);
  if (options.accepted && !success) {
    throw new Error('The live agent turn failed verification.');
  }

  if (!options.accepted && (success || !AUTH_FAILURE.test(result.stderr + '\n' + result.stdout))) {
    throw new Error('Could not confirm rejection of the invalid credential.');
  }
};
