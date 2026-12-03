import type { HostStatus, HostTarget } from '@agent-box/host-platform';
import type { BackendProbe } from '@agent-box/smolvm';

import { providerExecutable } from '@agent-box/auth';
import {
  currentAccount,
  detectHostTarget,
  hostStatus,
  hostTarget,
  isUnprivileged,
  systemToolPath,
} from '@agent-box/host-platform';
import { packHashTool } from '@agent-box/images';
import { probeBackend } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs';

import type { Family, Name, Tool } from './install-hints.ts';
import type { CheckedRequirement } from './kvm.ts';

import {
  distroFamily,
  installCommand,
  installHint,
  MIN_GIT_MAJOR,
  MIN_GIT_MINOR,
  smolvmHint,
} from './install-hints.ts';
import { kvmRequirement } from './kvm.ts';

/**
 * Matches `git --version` output on Linux and macOS (including Apple Git suffixes) and captures
 * major/minor.
 */
const GIT_VERSION = /^git version (\d+)\.(\d+)(?:\.\d+)*(?: \(Apple Git-[\d.]+\))?$/u;

/**
 * Timeout in milliseconds for host version and `getent` subprocess probes.
 */
const VERSION_TIMEOUT_MS = 5000;

/**
 * Maximum stdout buffer in bytes accepted from host version and `getent` subprocess probes.
 */
const VERSION_OUTPUT_BYTES = 1024;

/**
 * Allows up to Linux's maximum number of supplementary GIDs as decimal text.
 */
const ACCOUNT_GROUP_OUTPUT_BYTES = 1024 * 1024;

/**
 * Lists host tools in status order with only the hash tool that the host runs. Linux requires
 * `timeout` for host Git. macOS omits it because releases before version 27 lack it and host Git
 * runs without it there.
 */
const hostTools = (os: HostTarget['os']): ReadonlyArray<Tool> => [
  'sqlite3',
  'git',
  ...(os === 'linux' ? (['timeout'] as const) : []),
  'mkfifo',
  'sleep',
  'rm',
  packHashTool(os),
  'mkfs.ext4',
  'pass',
  'secret-tool',
  'infocmp',
];
/**
 * Utilities whose absence degrades optional features without blocking core box readiness.
 */
const OPTIONAL = new Set<Name>(['secret-tool', 'pass', 'infocmp', 'mkfs.ext4']);

/**
 * A non-mutating requirement check with its installation hint when unavailable.
 */
export type Requirement = {
  /**
   * Dependency identifier shown in status tables and error messages.
   */
  name: Name;

  /**
   * Whether the dependency passed its availability, version, and trust checks.
   */
  ok: boolean;

  /**
   * Whether a failure blocks overall host readiness rather than an optional integration.
   */
  required: boolean;

  /**
   * Resolved path, version, device metadata, or failure explanation for display.
   */
  detail: string;

  /**
   * Actionable installation or repair instruction, or `null` when satisfied or unactionable.
   */
  hint: string | null;

  /**
   * An installed launcher or one of its dependencies failed its trust check.
   */
  unsafe?: true;
};

/**
 * Probes are injected together so a simulated host never invokes the real backend.
 */
export type RequirementProbes = {
  /**
   * Probes the `smolvm` backend binary, version, and trust status for the target host.
   */
  backend: (target: HostTarget) => BackendProbe;

  /**
   * Verifies that a candidate system tool path exists, is executable, and satisfies OS trust rules.
   */
  executable: (path: string, os: HostTarget['os']) => boolean;

  /**
   * Resolve optional provider tools under their own path policy.
   */
  providerExecutable: (path: string, os: HostTarget['os']) => boolean;

  /**
   * The system executable's version line, or an empty string when it cannot be read.
   */
  gitVersion: (path: string) => string;

  /**
   * Reads ownership, mode bits, and device type for a host path such as `/dev/kvm`.
   */
  stat: (path: string) => {
    uid: number;
    gid: number;
    mode: number;
    characterDevice: boolean;
  };

  /**
   * Checks POSIX access permissions on `path` for `mode`, throwing when denied.
   */
  access: (path: string, mode: number) => void;

  /**
   * Reads `/etc/os-release` text on Linux, or returns an empty string when unavailable.
   */
  osRelease: () => string;

  /**
   * The system's group name for the GID, or undefined if it cannot be resolved.
   */
  groupName: (gid: number) => string | undefined;

  /**
   * The account's primary and supplementary GIDs from the system group database.
   */
  accountGroups: (user: string) => Array<number> | undefined;

  /**
   * Reads Linux process credentials, name, or cgroup membership when available.
   */
  processFile: (pid: number | 'self', file: 'status' | 'comm' | 'cgroup') => string | undefined;

  /**
   * The current account name, or undefined when the system cannot identify it.
   */
  username: () => string | undefined;
};

/**
 * The policy decision and probes for one invocation, including nested wizard dispatch.
 */
export type Platform = {
  /**
   * Evaluated host target and support policy for the current process.
   */
  host: HostStatus;

  /**
   * Effective POSIX user ID of the process, or `undefined` when unavailable.
   */
  euid: number | undefined;

  /**
   * Host inspection probes used for all backend, tool, and device checks.
   */
  probes: RequirementProbes;
};

/**
 * Default production probes that inspect the real host filesystem, processes, and `smolvm` backend.
 */
const SYSTEM_PROBES: RequirementProbes = {
  /**
   * Delegates `smolvm` discovery and verification to `@agent-box/smolvm`.
   */
  backend: probeBackend,

  /**
   * Report only installations accepted by the provider runtime.
   */
  providerExecutable,

  /**
   * Runs `<path> --version` in a minimal environment with bounded timeout and output size.
   */
  gitVersion: (path) => {
    const result = spawnSync(path, ['--version'], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: VERSION_OUTPUT_BYTES,
      killSignal: 'SIGKILL',
    });
    return result.status === 0 ? result.stdout.trim() : '';
  },

  /**
   * Follows symlinks via `statSync` to inspect ownership, mode bits, and character-device status.
   */
  stat: (path) => {
    const stat = statSync(path);
    return {
      uid: stat.uid,
      gid: stat.gid,
      mode: stat.mode,
      characterDevice: stat.isCharacterDevice(),
    };
  },

  /**
   * Checks permissions synchronously via `fs.accessSync`.
   */
  access: (path, mode) => accessSync(path, mode),

  /**
   * Validates Linux tools through `systemToolPath` trust checks and macOS tools via `X_OK` regular
   * files.
   */
  executable: (path, os) => {
    if (os === 'linux') {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        return false;
      }

      systemToolPath(path, os);
      return true;
    }

    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },

  /**
   * Consult system group resolution, including accounts managed outside /etc/group.
   */
  groupName: (gid) => {
    let getent: string;
    try {
      getent = systemToolPath('/usr/bin/getent');
    } catch {
      return undefined;
    }

    const result = spawnSync(getent, ['group', String(gid)], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: VERSION_OUTPUT_BYTES,
      killSignal: 'SIGKILL',
    });
    return result.status === 0 ? result.stdout.split(':')[0] || undefined : undefined;
  },

  /**
   * Passing an account to id queries the system database instead of the current process groups.
   */
  accountGroups: (user) => {
    try {
      const id = systemToolPath('/usr/bin/id');
      const result = spawnSync(id, ['-G', '--', user], {
        cwd: '/',
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        encoding: 'utf8',
        timeout: VERSION_TIMEOUT_MS,
        maxBuffer: ACCOUNT_GROUP_OUTPUT_BYTES,
        killSignal: 'SIGKILL',
      });
      const groups = result.status === 0 ? result.stdout.trim() : '';
      return /^\d+(?:[ \t]+\d+)*$/u.test(groups) ? groups.split(/[ \t]+/u).map(Number) : undefined;
    } catch {
      return undefined;
    }
  },

  /**
   * Reads procfs files directly so compiled and Node invocations see their own credentials.
   */
  processFile: (pid, file) => {
    try {
      return readFileSync(`/proc/${pid}/${file}`, 'utf8');
    } catch {
      return undefined;
    }
  },

  /**
   * Read the OS account independently of shell environment variables.
   */
  username: () => {
    try {
      return currentAccount().username;
    } catch {
      return undefined;
    }
  },

  /**
   * Reads `/etc/os-release` as UTF-8, returning an empty string if unreadable.
   */
  osRelease: () => {
    try {
      return readFileSync('/etc/os-release', 'utf8');
    } catch {
      return '';
    }
  },
};

/**
 * Read process identity only when a caller enters the CLI.
 */
export function currentPlatform(target = detectHostTarget(), euid = process.geteuid?.()): Platform {
  return {
    host: hostStatus(target, euid),
    euid,
    probes: SYSTEM_PROBES,
  };
}

/**
 * Returns the ordered fixed candidate paths probed for `name` on Linux or macOS.
 */
function toolPaths(name: Tool, linux: boolean): Array<string> {
  if (name === 'mkfs.ext4') {
    return linux
      ? ['/usr/sbin/mkfs.ext4', '/sbin/mkfs.ext4']
      : [
          '/usr/sbin/mkfs.ext4',
          '/sbin/mkfs.ext4',
          '/opt/homebrew/bin/mkfs.ext4',
          '/opt/homebrew/opt/e2fsprogs/sbin/mkfs.ext4',
          '/usr/local/bin/mkfs.ext4',
        ];
  }

  if (name === 'pass' || name === 'secret-tool') {
    return (
      linux
        ? ['/usr/bin', '/bin', '/usr/local/bin']
        : ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin']
    ).map((dir) => dir + '/' + name);
  }

  if (name === 'sleep' || name === 'rm') {
    return ['/bin/' + name];
  }

  return ['/usr/bin/' + name];
}

/**
 * Verifies that the discovered `git` executable reports at least `MIN_GIT`.
 */
function gitRequirement(path: string, platform: Platform, family: Family): CheckedRequirement {
  const version = platform.probes.gitVersion(path);
  const match = GIT_VERSION.exec(version);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  const ok = major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= MIN_GIT_MINOR);
  const detail = match ? `${path} (${version})` : `Could not determine the Git version at ${path}.`;
  return {
    name: 'git',
    ok,
    required: true,
    detail,
    hint: ok ? null : installHint('git', platform.host.os, family),
  };
}

/**
 * Converts a `smolvm` backend probe into a readiness requirement, flagging untrusted installs.
 */
function smolvmRequirement(
  platform: Platform,
  checked = readinessBackend(platform),
): CheckedRequirement {
  const detail = checked.error ?? `${checked.binary} (${checked.version})`;
  if (checked.unsafe) {
    return unsafeRequirement('smolvm', detail);
  }

  const canInstall = platform.host.os !== 'linux' || isUnprivileged(platform.euid);
  const hint =
    !checked.supported && !checked.invalidConfiguration && canInstall
      ? smolvmHint(hostTarget(platform.host))
      : null;
  return { name: 'smolvm', ok: checked.supported, required: true, detail, hint };
}

/**
 * Evaluates the requested dependency names in order, skipping Linux-only checks on macOS.
 */
export function checkTools(
  platform: Platform,
  names: ReadonlyArray<Name>,
  family: Family,
  backend?: BackendProbe,
): Array<CheckedRequirement> {
  const { host, probes } = platform;
  const linux = host.os === 'linux';
  const result: Array<CheckedRequirement> = [];
  for (const name of names) {
    if (name === 'smolvm') {
      result.push(smolvmRequirement(platform, backend));
    } else if (name === 'KVM') {
      if (linux) {
        result.push(kvmRequirement(probes));
      }
    } else if (linux || name !== 'secret-tool') {
      result.push(toolRequirement(name, platform, family));
    }
  }

  return result;
}

/**
 * Search fixed candidates, retaining the trust failure if none can be used.
 */
function toolRequirement(name: Tool, platform: Platform, family: Family): CheckedRequirement {
  const { host, probes } = platform;
  const paths = toolPaths(name, host.os === 'linux');
  let refused: CheckedRequirement | undefined;
  for (const path of paths) {
    try {
      const available =
        name === 'pass' || name === 'secret-tool'
          ? probes.providerExecutable(path, host.os)
          : probes.executable(path, host.os);
      if (!available) {
        continue;
      }
    } catch (error) {
      refused ??= unsafeRequirement(name, error instanceof Error ? error.message : path);
      continue;
    }

    if (name === 'git') {
      return gitRequirement(path, platform, family);
    }

    return { name, ok: true, required: !OPTIONAL.has(name), detail: path, hint: null };
  }

  return (
    refused ?? {
      name,
      ok: false,
      required: !OPTIONAL.has(name),
      detail: 'Missing or not executable: ' + paths.join(', '),
      hint: installHint(name, host.os, family),
    }
  );
}

/**
 * A rejected installation requires manual repair before this command may run.
 */
function unsafeRequirement(name: Tool | 'smolvm', detail: string): CheckedRequirement {
  return {
    name,
    ok: false,
    required: !OPTIONAL.has(name),
    detail,
    hint: 'Repair the reported path. Restore the expected owner, permissions and target.',
    unsafe: true,
  };
}

/**
 * Resolves the Linux distribution family from `/etc/os-release`, returning `'generic'` on macOS.
 */
export function distribution(platform: Platform): Family {
  return platform.host.os === 'linux' ? distroFamily(platform.probes.osRelease()) : 'generic';
}

/**
 * The host target of an injected platform, or `undefined` to let the command detect the host.
 */
export function platformTarget(platform: Platform | undefined): HostTarget | undefined {
  return platform === undefined ? undefined : hostTarget(platform.host);
}

/**
 * The host-wide readiness report and the first required installation step, if any.
 */
export type HostRequirements = {
  /**
   * Host target and support status evaluated for the invocation.
   */
  host: HostStatus;

  /**
   * Single `smolvm` backend probe result reused across readiness output.
   */
  backend: BackendProbe;

  /**
   * Ordered requirement rows covering `smolvm`, Linux `KVM`, and host CLI utilities.
   */
  requirements: Array<Requirement>;

  /**
   * First missing required dependency's repair command and hint, or `null` when ready.
   */
  install: { argv: Array<string>; needsTerminal: boolean; reason: string } | null;
};

/**
 * Probes the `smolvm` backend unless running privileged or with unknown `euid` on Linux.
 */
function readinessBackend({ host, probes, euid }: Platform): BackendProbe {
  if (host.os === 'linux' && !isUnprivileged(euid)) {
    const error = euid === 0 ? 'not probed as root' : 'effective user ID unknown';
    return { binary: null, version: null, supported: false, error };
  }

  return probes.backend(hostTarget(host));
}

/**
 * Inspect all supported operations from a single version probe, including optional utilities.
 */
export function inspectRequirements(platform: Platform): HostRequirements {
  const backend = readinessBackend(platform);
  const family = distribution(platform);
  const checked = checkTools(
    platform,
    ['smolvm', 'KVM', ...hostTools(platform.host.os)],
    family,
    backend,
  );
  const requirements = checked.map(({ name, ok, required, detail, hint, unsafe }): Requirement => {
    return unsafe
      ? { name, ok, required, detail, hint, unsafe }
      : { name, ok, required, detail, hint };
  });
  const missing = checked.find((item) => item.required && !item.ok);
  let install: HostRequirements['install'] = null;
  if (missing?.hint) {
    const argv = missing.unsafe
      ? []
      : (missing.installArgv ?? installCommand(missing.name, platform.host.os, family));
    install = {
      argv,
      needsTerminal: argv[0] === 'sudo' || argv[0] === 'xcode-select',
      reason: missing.hint,
    };
  }

  return { host: platform.host, backend, requirements, install };
}
