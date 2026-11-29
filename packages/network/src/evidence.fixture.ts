import type {
  MachineMount,
  MachineNetwork,
  MachineNetworkEvidence,
  MachineStatus,
} from '@agent-box/smolvm';

import { exactHostPattern, RESTRICTED_NETWORK_BACKEND } from '@agent-box/smolvm';

import type { NetworkPolicy } from './policy.ts';

import { DENY_CIDRS } from './rules.ts';

/**
 * Returns the pinned backend evidence a healthy fake machine would report.
 */
export const expectedNetEvidence = (
  policy: NetworkPolicy,
  status: Pick<MachineStatus, 'state'>,
  mounts: ReadonlyArray<MachineMount> = [],
): MachineNetworkEvidence => {
  const network = policy.mode === 'restricted';
  const configured: MachineNetwork = {
    network,
    backend: network ? RESTRICTED_NETWORK_BACKEND : null,
    hosts: policy.hosts.map(exactHostPattern),
    deniedCidrs: network ? DENY_CIDRS : [],
    additionalEgress: false,
    hostAttachments: false,
    mounts,
  };
  return {
    configured,
    running: status.state === 'running' ? { ...configured, hosts: [] } : undefined,
  };
};
