/**
 * Native CPU names, with the architecture used by a matching OCI guest.
 */
const ARCHITECTURES = {
  /**
   * 64-bit ARM hosts (`arm64`, `aarch64`), paired with an `arm64` OCI guest image.
   */
  arm64: { arch: 'arm64', guestArch: 'arm64' },

  /**
   * 64-bit x86 hosts (`x64`, `x86_64`, `amd64`), paired with an `amd64` OCI guest image.
   */
  x64: { arch: 'x64', guestArch: 'amd64' },

  /**
   * Fallback for any unrecognized or unsupported host CPU; refused by host policy and image
   * selection.
   */
  other: { arch: 'other', guestArch: 'other' },
} as const;

/**
 * Host identity, independent of installed dependencies.
 */
export type HostTarget = {
  os: 'darwin' | 'linux' | 'other';
} & (typeof ARCHITECTURES)[keyof typeof ARCHITECTURES];

/**
 * A native guest architecture that can identify a Linux image.
 */
export type GuestArch = Exclude<HostTarget['guestArch'], 'other'>;

/**
 * Detect the running host at invocation time, normalizing Node, kernel and OCI spellings.
 */
export function detectHostTarget(
  os: string = process.platform,
  cpu: string = process.arch,
): HostTarget {
  const system = os === 'darwin' || os === 'linux' ? os : 'other';
  switch (cpu) {
    case 'arm64':
    case 'aarch64':
      return { os: system, ...ARCHITECTURES.arm64 };
    case 'x64':
    case 'x86_64':
    case 'amd64':
      return { os: system, ...ARCHITECTURES.x64 };
    default:
      return { os: system, ...ARCHITECTURES.other };
  }
}

/**
 * Architecture spelling used in a pinned smolvm release archive.
 */
export function releaseArchitecture(target: HostTarget): string {
  return target.arch === 'x64' ? 'x86_64' : target.arch;
}

/**
 * The exact smolvm release accepted by CLI policy.
 */
export const SUPPORTED_VERSION = 'smolvm 1.37.7';

/**
 * Expected SHA-256 digests of the Linux tarballs for the pinned release.
 */
export const SMOLVM_SHA256 = {
  /**
   * Digest of the Linux arm64 tarball.
   */
  arm64: '212ca904eebd955a48702661746a4c1099578034ee66fa622d6fb12e353f2c22',

  /**
   * Digest of the Linux x86_64 tarball.
   */
  x86_64: 'be1fc77abb10e8af9b54b72baf643aa26f2029d55581cd69e6f625c9562b6248',
} as const;

/**
 * Host status shared by the entry gate and the read-only status report.
 */
export type HostStatus = HostTarget &
  ({ support: 'supported'; warning: null } | { support: 'refuse'; warning: string });

/**
 * The bare target a status was evaluated for, without the support decision. This is an explicit
 * copy: a status passed where a `HostTarget` is expected would be copied by the native build and
 * shared by Node.
 */
export function hostTarget(status: HostStatus): HostTarget {
  return detectHostTarget(status.os, status.arch);
}

/**
 * Displays the effective host support while preserving the status values used in JSON.
 */
export function hostSupportLabel(support: string): string {
  return support === 'refuse' ? 'refused' : support;
}

/**
 * An unprivileged Linux invocation needs a known, positive effective UID.
 */
export function isUnprivileged(euid: number | undefined): boolean {
  return euid !== undefined && Number.isSafeInteger(euid) && euid > 0;
}

/**
 * Evaluate the gate without opening files, resolving credentials or probing the backend.
 */
export function hostStatus(target: HostTarget, euid: number | undefined): HostStatus {
  if (target.os === 'linux') {
    if (euid === 0) {
      return {
        ...target,
        support: 'refuse',
        warning: 'abx refuses to operate as root on Linux. Run it as an unprivileged user.',
      };
    }

    if (!isUnprivileged(euid)) {
      return {
        ...target,
        support: 'refuse',
        warning: 'abx could not determine the effective user ID on Linux.',
      };
    }

    if (target.arch === 'other') {
      return {
        ...target,
        support: 'refuse',
        warning: 'Linux VM commands require an arm64 or x86_64 host and a matching guest image.',
      };
    }

    return { ...target, support: 'supported', warning: null };
  }

  if (target.os === 'darwin' && target.arch === 'arm64') {
    return { ...target, support: 'supported', warning: null };
  }

  return {
    ...target,
    support: 'refuse',
    warning: 'abx requires an Apple Silicon Mac or a Linux host with an arm64 or x86_64 CPU.',
  };
}

export {
  checkLinuxSystemPath,
  resolveExecutablePath as resolveTrustedExecutable,
  systemToolPath,
} from './trusted-executable.ts';
export type {
  ExecutableFilesystem,
  ExecutableLookup,
  ExecutablePolicy,
} from './trusted-executable.ts';

export { checkLinuxElf } from './linux-elf.ts';

export { checkOpenStateFile, checkStateFile, checkStateFilesystem } from './state-filesystem.ts';
export { linuxMountType } from './linux-mount.ts';
export { hasOtherWriters } from './linux-permissions.ts';
export { currentAccount, isAccountId } from './account.ts';
export { enableCompiledNss } from './nss.ts';
