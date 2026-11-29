import type { HostTarget } from '@agent-box/host-platform';

import { releaseArchitecture, SMOLVM_SHA256, SUPPORTED_VERSION } from '@agent-box/host-platform';

/**
 * Minimum supported Git major version required for host workspace operations.
 */
export const MIN_GIT_MAJOR = 2;

/**
 * Minimum supported Git minor version (`symbolic-ref --no-recurse` needs Git 2.39).
 */
export const MIN_GIT_MINOR = 39;

/**
 * Formatted minimum Git version string shown in installation hints.
 */
const MIN_GIT = `${MIN_GIT_MAJOR}.${MIN_GIT_MINOR}`;

/**
 * Bare `smolvm` release version extracted from `SUPPORTED_VERSION` for download URLs and paths.
 */
const RELEASE = SUPPORTED_VERSION.replace('smolvm ', '');

/**
 * GitHub release page URL for the pinned `smolvm` version.
 */
const RELEASE_URL = 'https://github.com/smol-machines/smolvm/releases/tag/v' + RELEASE;

/**
 * Fallback hint when a built-in macOS system utility is missing from its fixed path.
 */
const SYSTEM_TOOL = 'Restore the macOS system tool at its trusted path or update macOS.';

/**
 * Shared `[debian, fedora, suse]` package tuple for tools provided by GNU coreutils.
 */
const COREUTILS = ['coreutils', 'coreutils', 'coreutils'] as const;

/**
 * Linux package names per host utility in `[debian, fedora, suse]` order.
 */
const INSTALL = {
  /**
   * Package providing the `sqlite3` CLI across Debian, Fedora/RHEL, and SUSE.
   */
  sqlite3: ['sqlite3', 'sqlite', 'sqlite3'],

  /**
   * Package providing system `git` across Debian, Fedora/RHEL, and SUSE.
   */
  git: ['git', 'git', 'git'],

  /**
   * Package providing GNU `timeout` on Linux.
   */
  timeout: COREUTILS,

  /**
   * Package providing `mkfifo` for landing transactions on Linux.
   */
  mkfifo: COREUTILS,

  /**
   * Package providing `rm` on Linux.
   */
  rm: COREUTILS,

  /**
   * Package providing `sleep` on Linux.
   */
  sleep: COREUTILS,

  /**
   * MacOS provides shasum at its fixed system path.
   */
  shasum: COREUTILS,

  /**
   * Linux ships the pack verification tool in coreutils.
   */
  sha256sum: COREUTILS,

  /**
   * Package providing `mkfs.ext4` for formatting ext4 images.
   */
  'mkfs.ext4': ['e2fsprogs', 'e2fsprogs', 'e2fsprogs'],

  /**
   * Package providing `secret-tool` for Linux Secret Service credential storage.
   */
  'secret-tool': ['libsecret-tools', 'libsecret', 'libsecret-tools'],

  /**
   * Package providing the `pass` password store CLI.
   */
  pass: ['pass', 'pass', 'password-store'],

  /**
   * Package providing `infocmp` for exporting host terminfo entries into boxes.
   */
  infocmp: ['ncurses-bin', 'ncurses', 'ncurses-utils'],
} as const;

/**
 * Host CLI utility name tracked by `INSTALL` and probed at fixed system paths.
 */
export type Tool = keyof typeof INSTALL;

/**
 * Any host dependency reported in readiness checks, including `smolvm` and Linux `KVM`.
 */
export type Name = Tool | 'smolvm' | 'KVM';

/**
 * Linux distribution family used to choose the native package manager (`apt`, `dnf`, or `zypper`).
 */
export type Family = 'debian' | 'fedora' | 'suse' | 'generic';
/**
 * Identify the first recognized distribution or parent without evaluating os-release as shell.
 */
export function distroFamily(release: string): Family {
  /**
   * Extracts an unquoted `KEY=VALUE` field from `/etc/os-release`, or `''` if absent.
   */
  const field = (key: string) =>
    release
      .split('\n')
      .find((line) => line.startsWith(key + '='))
      ?.slice(key.length + 1)
      .trim()
      .replaceAll(/^["']|["']$/gu, '') ?? '';
  for (const id of (field('ID') + ' ' + field('ID_LIKE')).toLowerCase().split(/\s+/u)) {
    if (['debian', 'ubuntu'].includes(id)) {
      return 'debian';
    }

    if (['fedora', 'rhel', 'centos'].includes(id)) {
      return 'fedora';
    }

    if (id.includes('suse') || id === 'sles') {
      return 'suse';
    }
  }

  return 'generic';
}

/**
 * Returns the single-command install argv for `name` on the given OS and Linux family, or `[]` when
 * manual.
 */
export function installCommand(name: Name, os: HostTarget['os'], family: Family): Array<string> {
  if (name === 'smolvm' || name === 'KVM') {
    return [];
  }

  const [apt, dnf, zypper] = INSTALL[name];
  if (os === 'darwin') {
    if (name === 'git') {
      return ['xcode-select', '--install'];
    }

    if (name === 'mkfs.ext4' || name === 'pass') {
      return ['brew', 'install', name === 'pass' ? 'pass' : 'e2fsprogs'];
    }

    return [];
  }

  if (family === 'debian') {
    return ['sudo', 'apt', 'install', apt];
  }

  if (family === 'fedora') {
    return ['sudo', 'dnf', 'install', dnf];
  }

  if (family === 'suse') {
    return ['sudo', 'zypper', 'install', zypper];
  }

  return [];
}

/**
 * Formats the user-facing installation hint for a missing or outdated host tool.
 */
export function installHint(name: Tool, os: HostTarget['os'], family: Family): string {
  const argv = installCommand(name, os, family);
  if (name === 'git') {
    const install = argv.length ? argv.join(' ') : 'your system package manager';
    return `Git ${MIN_GIT} or later is required at /usr/bin/git. Install or upgrade system Git with ${install}.`;
  }

  if (argv.length > 0) {
    let tool: string = name;
    if (name === 'timeout') {
      tool = 'GNU timeout at /usr/bin/timeout';
    } else if (name === 'sqlite3') {
      tool = 'the SQLite CLI at /usr/bin/sqlite3';
    } else if (name === 'sha256sum') {
      tool = 'sha256sum at /usr/bin/sha256sum';
    }

    return `Install ${tool}: ${argv.join(' ')}`;
  }

  return os === 'darwin' ? SYSTEM_TOOL : `Install ${name} with your system package manager.`;
}

/**
 * Builds the manual download and SHA-256 verification instructions for the pinned `smolvm` release.
 */
export function smolvmHint(host: HostTarget): string {
  if (host.os === 'linux') {
    const arch = releaseArchitecture(host);
    if (arch !== 'arm64' && arch !== 'x86_64') {
      return `No pinned Linux archive is available for this architecture. See ${RELEASE_URL}.`;
    }

    const archive = `smolvm-${RELEASE}-linux-${arch}.tar.gz`;
    const digest = SMOLVM_SHA256[arch];
    return (
      `Download ${archive} from ${RELEASE_URL}. Extract to ~/.smolvm and link the launcher ` +
      'at ~/.local/bin/smolvm after verifying its SHA-256 with ' +
      `printf '%s\\n' '${digest}  ${archive}' | sha256sum -c -`
    );
  }

  return (
    `Install ${SUPPORTED_VERSION} from ${RELEASE_URL}. Verify the release SHA-256, ` +
    `extract to ~/.local/opt/smolvm-${RELEASE} and link the launcher at ~/.local/bin/smolvm.`
  );
}
