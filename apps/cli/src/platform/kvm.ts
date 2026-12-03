import { escapeOutput } from '@agent-box/smolvm';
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

  if (probes.accountGroups(user)?.includes(gid)) {
    const staleHint = staleSessionHint(user, gid, probes);
    if (staleHint !== undefined) {
      return { hint: staleHint };
    }
  }

  const installArgv = ['sudo', 'usermod', '-aG', KVM_GROUP, user];
  return {
    hint: `${hint} If your account is missing from ${KVM_GROUP}, run ${installArgv.join(' ')} and log in again.`,
    installArgv,
  };
}

/**
 * Read the real UID and GID: access(2) checks the real GID and supplementary groups.
 */
function processStatus(probes: RequirementProbes, pid: number | 'self', gid: string) {
  const status = probes.processFile(pid, 'status');
  if (status === undefined) {
    return undefined;
  }

  const id = status.match(/^Pid:[ \t]+(\d+)$/mu)?.[1];
  const parent = status.match(/^PPid:[ \t]+(\d+)$/mu)?.[1];
  const uid = status.match(/^Uid:[ \t]+(\d+)\b/mu)?.[1];
  const realGid = status.match(/^Gid:[ \t]+(\d+)\b/mu)?.[1];
  const groups = status.match(/^Groups:([ \t\d]*)$/mu)?.[1];
  if (
    id === undefined ||
    parent === undefined ||
    uid === undefined ||
    realGid === undefined ||
    groups === undefined
  ) {
    return undefined;
  }

  return {
    pid: Number(id),
    parent: Number(parent),
    uid,
    hasGroup:
      realGid === gid ||
      groups
        .trim()
        .split(/[ \t]+/u)
        .includes(gid),
  };
}

/**
 * Recognize the user manager's own scope on cgroup v1 or v2.
 */
function isUserManager(cgroup: string, uid: string): boolean {
  const scope = `/user@${uid}.service/init.scope`;
  return cgroup
    .split('\n')
    .some((line) => /^(?:0::|\d+:name=systemd:)\//u.test(line) && line.endsWith(scope));
}

/**
 * Identify the oldest same-account process in the chain that inherited stale group credentials.
 */
function staleAncestor(probes: RequirementProbes, group: string) {
  let culprit = processStatus(probes, 'self', group);
  if (culprit === undefined || culprit.hasGroup) {
    return undefined;
  }

  const visited = new Set([culprit.pid]);
  while (culprit.parent !== 0 && !visited.has(culprit.parent)) {
    const parent = processStatus(probes, culprit.parent, group);
    if (
      parent === undefined ||
      parent.pid !== culprit.parent ||
      parent.uid !== culprit.uid ||
      parent.hasGroup
    ) {
      break;
    }

    visited.add(parent.pid);
    culprit = parent;
  }

  return culprit;
}

/**
 * Format a manual repair because refreshing process credentials requires a new session.
 */
function staleSessionHint(
  user: string,
  gid: number,
  probes: RequirementProbes,
): string | undefined {
  const culprit = staleAncestor(probes, String(gid));
  if (culprit === undefined) {
    return undefined;
  }

  const { pid, uid } = culprit;
  const cgroup = probes.processFile(pid, 'cgroup');
  const intro = 'This session predates the kvm group change.';
  const oneCommand = "For one command, use sg kvm -c '<abx command>'.";
  if (cgroup !== undefined && isUserManager(cgroup, uid)) {
    return `${intro} Your systemd user manager (PID ${pid}) still lacks kvm. Run loginctl terminate-user ${user} (ends all sessions) or reboot. ${oneCommand}`;
  }

  const comm = probes.processFile(pid, 'comm')?.replace(/\n$/u, '');
  const name = comm ? `${escapeOutput(comm)} (PID ${pid})` : `Process ${pid}`;
  return `${intro} ${name} still lacks kvm. Restart it from a fresh login. ${oneCommand}`;
}
