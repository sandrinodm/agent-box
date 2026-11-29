import { constants } from 'node:fs';

import type { Requirement, RequirementProbes } from './requirements.ts';

/**
 * Linux KVM character device path checked for hardware virtualization access.
 */
const DEVICE = '/dev/kvm';

/**
 * Permission and special-mode bitmask (`07777`) used to format device modes in octal.
 */
const MODE_BITS = 0o7777;

/**
 * Fallback hint shown when `/dev/kvm` is missing or not a character device.
 */
const ENABLE_KVM = 'Enable hardware virtualization (KVM) and ensure the kernel exposes /dev/kvm.';

/**
 * The conventional group for access to the host KVM device.
 */
const KVM_GROUP = 'kvm';

/**
 * Both permission bits the device group needs for KVM access.
 */
const GROUP_READ_WRITE = 0o060;

/**
 * Restricts the suggested shell command to usernames that need no escaping.
 */
const SAFE_ACCOUNT_NAME = /^[a-z_][a-z0-9_.-]*$/iu;

/**
 * Explains why an account can see a different result in a remote session.
 */
const SEAT_ACCESS = 'Access granted at a desktop seat does not apply over SSH.';

/**
 * An internal requirement with its single-command repair when known.
 */
export type CheckedRequirement = Requirement & { installArgv?: Array<string> };

/**
 * Verifies `/dev/kvm` exists as a character device and is readable and writable by the current
 * user.
 */
export function kvmRequirement(probes: RequirementProbes): CheckedRequirement {
  let detail = DEVICE;
  try {
    const stat = probes.stat(DEVICE);
    const mode = (stat.mode & MODE_BITS).toString(8).padStart(4, '0');
    detail += ` owner=${stat.uid} group=${stat.gid} mode=${mode}`;
    if (!stat.characterDevice) {
      return {
        name: 'KVM',
        ok: false,
        required: true,
        detail: detail + ' is not a character device',
        hint: ENABLE_KVM,
      };
    }

    try {
      probes.access(DEVICE, constants.R_OK | constants.W_OK);
    } catch {
      const repair = kvmRepair(stat.gid, stat.mode, probes);
      return {
        name: 'KVM',
        ok: false,
        required: true,
        detail: detail + ' is inaccessible',
        ...repair,
      };
    }

    return {
      name: 'KVM',
      ok: true,
      required: true,
      detail: detail + ' (readable and writable)',
      hint: null,
    };
  } catch {
    return {
      name: 'KVM',
      ok: false,
      required: true,
      detail: detail + ' is inaccessible',
      hint: ENABLE_KVM,
    };
  }
}

/**
 * Produces manual permission advice and adds argv when the conventional kvm group can grant access.
 */
function kvmRepair(gid: number, mode: number, probes: RequirementProbes) {
  const group = probes.groupName(gid);
  const owner = group === undefined ? `GID ${gid}` : `group ${group} (GID ${gid})`;
  const hint = `Check read and write permissions on ${DEVICE}, owned by ${owner}. ${SEAT_ACCESS}`;
  if (group !== KVM_GROUP || (mode & GROUP_READ_WRITE) !== GROUP_READ_WRITE) {
    return { hint };
  }

  const user = probes.username();
  if (user === undefined || !SAFE_ACCOUNT_NAME.test(user)) {
    return { hint };
  }

  const installArgv = ['sudo', 'usermod', '-aG', KVM_GROUP, user];
  return {
    hint: `${hint} If your account is missing from ${KVM_GROUP}, run ${installArgv.join(' ')} and log in again.`,
    installArgv,
  };
}
