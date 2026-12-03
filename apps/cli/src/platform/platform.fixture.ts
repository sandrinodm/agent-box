import { detectHostTarget, hostStatus } from '@agent-box/host-platform';
import { PINNED_BACKEND, SUPPORTED_VERSION } from '@agent-box/smolvm';

import type { Platform, RequirementProbes } from './requirements.ts';

/**
 * A ready host for CLI tests that must never consult installed software or the actual KVM device.
 */
export function fixturePlatform(
  os = 'darwin',
  arch = 'arm64',
  euid = 1500,
  probes: Partial<RequirementProbes> = {},
): Platform {
  return {
    host: hostStatus(detectHostTarget(os, arch), euid),
    euid,
    probes: {
      gitVersion: () => 'git version 2.39.5',
      backend: () => ({
        binary: '/fixture/smolvm',
        version: SUPPORTED_VERSION,
        supported: true,
        identity: PINNED_BACKEND,
      }),
      executable: () => true,
      providerExecutable: probes.executable ?? (() => true),
      stat: () => ({ uid: 0, gid: 108, mode: 0o2_0660, characterDevice: true }),
      access: () => {},
      osRelease: () => 'ID=debian',
      groupName: () => 'kvm',
      accountGroups: () => undefined,
      processFile: () => undefined,
      username: () => 'fixture',
      ...probes,
    },
  };
}
