import type { MachineStatus, Smolvm } from '@agent-box/smolvm';

import { escapeOutput } from '@agent-box/smolvm';

import type { Box } from './state.ts';

import { CliError } from '../output/cli-error.ts';
import { verifyPolicy } from '../policy.ts';
import { assertGuestProfile } from './credentials/guest-profile.ts';
import { boxMounts } from './transcripts.ts';

/**
 * Value recorded in the `agent-box.base` machine label for scratch boxes that have no Git base
 * commit.
 */
const SCRATCH_BASE_LABEL = 'scratch';

/**
 * Verified host box record paired with its live smolvm machine status.
 */
export type InspectedBox = {
  /**
   * Reconciled box state (with `ready` recovered if the machine label was already set).
   */
  box: Box;

  /**
   * Live machine status returned by smolvm.
   */
  status: MachineStatus;
};

/**
 * Full set of smolvm machine labels attached when creating a box and checked on subsequent opens.
 */
export type BoxLabels = IdentityLabels & {
  /**
   * Recorded network egress mode (`off` or `restricted`).
   */
  'agent-box.net': Box['network']['mode'];

  /**
   * Stringified readiness flag (`'true'` or `'false'`) used for crash recovery.
   */
  'agent-box.ready': 'true' | 'false';
};

/**
 * Verifies a managed machine without starting it. Missing or inconsistent state preserves disk.
 */
export const inspectBox = (backend: Smolvm, saved: Box): InspectedBox => {
  const status = requireMachine(backend, saved);
  return { box: checkedBox(backend, saved, status), status };
};

/**
 * Returns a physical machine name derived from its immutable ID.
 */
export const machineName = (box: Box): string => {
  return `abx-${box.id}`;
};

/**
 * Builds smolvm labels attached to create or compared on a later open.
 */
export const boxLabels = (box: Box): BoxLabels => {
  return {
    ...identityLabels(box),
    'agent-box.net': box.network.mode,
    'agent-box.ready': box.ready ? 'true' : 'false',
  };
};

/**
 * Checks immutable state and machine labels without requiring a healthy policy.
 */
export const assertBoxIdentity = (box: Box, status: MachineStatus): void => {
  const labels = identityLabels(box);
  const matchesIdentity = Object.entries(labels).every(
    ([key, value]) => status.labels[key] === value,
  );
  if (!matchesIdentity || machineName(box) !== status.name) {
    throw labelMismatch();
  }

  if (
    status.labels['agent-box.login-profile'] !== box.loginProfile ||
    status.labels['agent-box.profile-route'] !== labels['agent-box.profile-route']
  ) {
    throw labelMismatch();
  }
};

/**
 * Checks labels against host state and recognizes the ready-label crash recovery window.
 */
export const reconcileBox = (box: Box, status: MachineStatus): Box => {
  assertBoxIdentity(box, status);
  const readyLabel = status.labels['agent-box.ready'];
  const recovered = !box.ready && readyLabel === 'true' ? { ...box, ready: true } : box;
  if (
    readyLabel !== String(recovered.ready) ||
    status.labels['agent-box.net'] !== box.network.mode
  ) {
    throw labelMismatch();
  }

  return recovered;
};

/**
 * Returns the machine status or reports its absence without changing host state.
 */
export const requireMachine = (backend: Smolvm, saved: Box): MachineStatus => {
  const status = backend.status(machineName(saved));
  if (!status) {
    throw missingMachine(saved);
  }

  return status;
};

/**
 * Reconciles supplied machine status against host identity and verifies live guest policy.
 */
export const checkedBox = (backend: Smolvm, saved: Box, status: MachineStatus): Box => {
  const box = reconcileBox(saved, status);
  assertGuestProfile(box);
  verifyPolicy(backend, status, {
    policy: box.network,
    bindings: box.bindings,
    mounts: boxMounts(box),
  });
  return box;
};

/**
 * Rejects machine states other than stopped or created.
 */
export const assertStartable = (status: MachineStatus): void => {
  if (status.state !== 'stopped' && status.state !== 'created') {
    throw new Error(`The machine cannot start from state ${escapeOutput(status.reportedState)}.`);
  }
};

/**
 * Explains why a box whose recorded machine is missing cannot be opened.
 */
export const missingMachine = (box: Box): Error => {
  const name = machineName(box);
  return new CliError(
    'machine-missing',
    `Machine ${name} is missing. Check the smolvm state directory before recovering ${box.name}.`,
  );
};

/**
 * Immutable identity labels written to a smolvm machine at creation time and verified on every
 * subsequent open.
 */
type IdentityLabels = {
  /**
   * Unique box UUID.
   */
  'agent-box.id': string;

  /**
   * Workspace UUID owning the box.
   */
  'agent-box.workspace': string;

  /**
   * User-facing box name within the workspace.
   */
  'agent-box.box': string;

  /**
   * Recorded Git base commit SHA, or `scratch` for non-Git boxes.
   */
  'agent-box.base': string;

  /**
   * Base image template identifier the machine was created from.
   */
  'agent-box.template': string;

  /**
   * Shared guest login profile name when the box is bound to one.
   */
  'agent-box.login-profile'?: string;

  /**
   * Shared native login route (`<agent>/<provider>/<mode>`) when the box uses `native://global`.
   */
  'agent-box.profile-route'?: string;
};

/**
 * Derives the immutable identity labels for a box, including optional shared login profile and
 * route labels when configured.
 */
const identityLabels = (box: Box): IdentityLabels => {
  // Only a shared guest login records its route. Other boxes carry at most the profile name.
  const login = box.auth?.find((entry) => entry.from === 'native://global');
  const labels: IdentityLabels = {
    'agent-box.id': box.id,
    'agent-box.workspace': box.workspaceId,
    'agent-box.box': box.name,
    'agent-box.base': box.base ?? SCRATCH_BASE_LABEL,
    'agent-box.template': box.template,
  };
  if (box.loginProfile) {
    labels['agent-box.login-profile'] = box.loginProfile;
  }

  if (login) {
    labels['agent-box.profile-route'] = [login.agent, login.provider, login.mode].join('/');
  }

  return labels;
};

/**
 * Builds the error thrown when host box state and live smolvm machine labels disagree.
 */
const labelMismatch = (): Error =>
  new Error('Box state and machine labels disagree. The machine disk was preserved.');
