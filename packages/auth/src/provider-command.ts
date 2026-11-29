import type { ExecutableFilesystem, HostTarget } from '@agent-box/host-platform';

import {
  currentAccount,
  checkLinuxSystemPath,
  detectHostTarget,
  resolveTrustedExecutable,
} from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Search order for macOS provider executables.
 */
const DARWIN_DIRECTORIES = ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'];

/**
 * Fixed Linux lookup directories, including administrator-installed providers.
 */
const LINUX_DIRECTORIES = ['/usr/bin', '/bin', '/usr/local/bin'];

/**
 * Accept a single existing Unix bus address. An autolaunch fallback could start a new bus.
 */
const SESSION_ADDRESS = /^unix:(?:path=\/|abstract=)[^;,\s]+(?:,guid=[a-f0-9]+)?$/u;

/**
 * GetNameOwner returns one unique bus name in a GVariant tuple.
 */
const SERVICE_OWNER = /^\('(:[0-9]+\.[0-9]+)',\)$/u;

/**
 * Bound each noninteractive session query before prompting.
 */
const SERVICE_PROBE_MS = 500;

/**
 * Explicit references work without a desktop session.
 */
const KEYRING_HINT =
  'Use --from pass://store/entry or --from sops:///path/to/secrets.enc.json#key.';

/**
 * The most output a provider command may produce. Larger output is treated as a failure.
 */
export const MAX_PROVIDER_OUTPUT_BYTES = 256 * 1024;

/**
 * Bound external password-manager operations.
 */
const PROVIDER_TIMEOUT_MS = 120_000;

/**
 * Account identity and XDG locations shared by all supported managers.
 */
const SAFE_ENV_NAMES = ['LOGNAME', 'USER', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR'];

/**
 * Additional environment variables forwarded from the host process for each supported secret
 * manager binary so it can locate its store, socket, or service-account credentials.
 */
const PROVIDER_ENV_NAMES = {
  /**
   * GPG agent terminal, keyring home, and password-store root for `pass`.
   */
  pass: ['GPG_TTY', 'GNUPGHOME', 'PASSWORD_STORE_DIR'],

  /**
   * GPG agent terminal, keyring home, and password-store root for `gopass`.
   */
  gopass: ['GPG_TTY', 'GNUPGHOME', 'PASSWORD_STORE_DIR'],

  /**
   * Existing user D-Bus session address for `secret-tool`.
   */
  'secret-tool': ['DBUS_SESSION_BUS_ADDRESS'],

  /**
   * Existing user D-Bus session address for `gdbus` service probes.
   */
  gdbus: ['DBUS_SESSION_BUS_ADDRESS'],

  /**
   * Systemd credentials directory for `systemd-creds` name lookups.
   */
  'systemd-creds': ['CREDENTIALS_DIRECTORY'],

  /**
   * Non-interactive service-account and Connect variables for 1Password CLI (`op`).
   */
  op: ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_HOST', 'OP_CONNECT_TOKEN'],

  /**
   * Key and cloud-KMS configuration variables for `sops` decryption.
   */
  sops: [
    'GNUPGHOME',
    'SOPS_AGE_KEY',
    'SOPS_AGE_KEY_FILE',
    'AWS_PROFILE',
    'AWS_REGION',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ],
} satisfies Record<string, ReadonlyArray<string>>;

/**
 * Parameters for a single secret provider subprocess invocation.
 */
type ProviderProcess = {
  /**
   * Unqualified executable name resolved inside the trusted binary directories.
   */
  readonly command: string;

  /**
   * Exact argument vector passed to `spawnSync` without shell interpolation.
   */
  readonly args: Array<string>;

  /**
   * Optional per-call variables; only `ABX_SECRET_<n>` names are forwarded to the child.
   */
  readonly environment?: Record<string, string> | undefined;
};

/**
 * Secret provider child operations, replaceable with dummy output in contract tests.
 */
export type ProviderRuntime = {
  /**
   * Host operating system identifier (`'darwin'`, `'linux'`, etc.) controlling tool selection.
   */
  readonly platform: string;

  /**
   * Runs a provider command with stdout captured up to `MAX_PROVIDER_OUTPUT_BYTES` and returns its
   * UTF-8 output, throwing a sanitized error on non-zero exit or timeout.
   */
  readonly capture: (request: ProviderProcess) => string;

  /**
   * Runs an interactive provider command attached to the controlling terminal stdin, throwing a
   * sanitized error on non-zero exit or timeout.
   */
  readonly prompt: (request: ProviderProcess) => void;
};

/**
 * Executes an installed manager from a trusted directory without consulting checkout PATH.
 */
export function providerRuntime(
  target = detectHostTarget(),
  filesystem?: ExecutableFilesystem,
): ProviderRuntime {
  const darwin = target.os === 'darwin';
  const directories = darwin ? DARWIN_DIRECTORIES : LINUX_DIRECTORIES;
  const childPath = darwin ? directories.join(':') : '/usr/bin:/bin';
  const home = darwin ? homedir() : currentAccount().homedir;

  /**
   * Resolves `command` within this runtime's trusted lookup directories and filesystem policy.
   */
  const binary = (command: string) => findBinary(command, target, directories, filesystem);

  /**
   * Spawns a trusted provider command with a scrubbed environment, capturing UTF-8 stdout up to
   * `MAX_PROVIDER_OUTPUT_BYTES` and throwing a sanitized error on failure or timeout.
   */
  function capture(request: ProviderProcess, timeout = PROVIDER_TIMEOUT_MS): string {
    const file = binary(request.command);
    if (target.os === 'linux') {
      const uid = currentAccount().uid;
      checkLinuxSystemPath('/usr/bin', target, uid, filesystem);
      checkLinuxSystemPath('/bin', target, uid, filesystem);
      if (request.command === 'op') {
        findBinary('awk', target, ['/usr/bin'], filesystem);
      }
    }

    const result = spawnSync(file, request.args, {
      cwd: '/',
      env: providerEnvironment(request, childPath, home, target.os),
      encoding: 'utf8',
      maxBuffer: MAX_PROVIDER_OUTPUT_BYTES,
      timeout,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.error !== undefined || result.status !== 0) {
      throw commandFailed(request.command);
    }

    return result.stdout;
  }

  return {
    platform: target.os,
    capture: (request) => {
      if (!darwin && request.command === 'secret-tool') {
        requireService(capture, binary);
      }

      return capture(request);
    },
    prompt: (request) => {
      if (!darwin && request.command === 'secret-tool') {
        requireService(capture, binary);
      }

      const file = binary(request.command);
      const env = providerEnvironment(request, childPath, home, target.os);
      // secret-tool prompts on the controlling terminal. Service errors can include private data.
      const result = darwin
        ? spawnSync(file, request.args, {
            cwd: '/',
            env,
            timeout: PROVIDER_TIMEOUT_MS,
            stdio: ['inherit', 'ignore', 'inherit'],
          })
        : spawnSync(file, request.args, {
            cwd: '/',
            env,
            timeout: PROVIDER_TIMEOUT_MS,
            stdio: ['inherit', 'ignore', 'ignore'],
          });
      if (result.error !== undefined || result.status !== 0) {
        throw commandFailed(request.command);
      }
    },
  };
}

/**
 * Query the existing service by its unique owner before allowing an interactive operation.
 */
function requireService(
  capture: (request: ProviderProcess, timeout: number) => string,
  binary: (name: string) => string,
): void {
  if (!SESSION_ADDRESS.test(process.env.DBUS_SESSION_BUS_ADDRESS ?? '')) {
    throw unavailableKeyring();
  }

  /**
   * Invokes a single non-interactive D-Bus method over the user session bus via `gdbus` with a
   * short timeout and returns trimmed GVariant output.
   */
  const call = (destination: string, path: string, method: string, args: Array<string>) =>
    capture(
      {
        command: 'gdbus',
        args: [
          'call',
          '--session',
          '--dest',
          destination,
          '--object-path',
          path,
          '--method',
          method,
          ...args,
        ],
      },
      SERVICE_PROBE_MS,
    ).trim();
  try {
    binary('secret-tool');
    const owner = call(
      'org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus.GetNameOwner',
      ['org.freedesktop.secrets'],
    );
    const unique = SERVICE_OWNER.exec(owner)?.[1];
    if (
      !unique ||
      call(
        unique,
        '/org/freedesktop/secrets/aliases/default',
        'org.freedesktop.DBus.Properties.Get',
        ['org.freedesktop.Secret.Collection', 'Locked'],
      ) !== '(<false>,)'
    ) {
      throw unavailableKeyring();
    }
  } catch {
    throw unavailableKeyring();
  }
}

/**
 * Inspect a fixed candidate without spawning the provider. Surface the failed Linux trust check
 * when the launcher exists so readiness can identify the component requiring repair.
 */
export function providerExecutable(path: string, os: HostTarget['os']): boolean {
  const slash = path.lastIndexOf('/');
  const command = path.slice(slash + 1);
  const directory = path.slice(0, slash);
  const target = detectHostTarget(os);
  if (os === 'linux') {
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      return false;
    }

    resolveTrustedExecutable(
      { target, account: currentAccount(), directory, policy: { consumer: 'provider' } },
      command,
    );
    return true;
  }

  try {
    findBinary(command, target, [directory]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches `directories` in order for a trusted executable matching `command`, throwing a
 * remediation error (including the first Linux trust-policy violation if any) when none qualify.
 */
function findBinary(
  command: string,
  target: HostTarget,
  directories: ReadonlyArray<string>,
  filesystem?: ExecutableFilesystem,
): string {
  const darwin = target.os === 'darwin';
  const account = currentAccount();
  let reason = '';
  for (const directory of directories) {
    try {
      return resolveTrustedExecutable(
        {
          target,
          account,
          directory,
          policy: { consumer: 'provider' },
          filesystem,
        },
        command,
      );
    } catch (error) {
      if (
        !reason &&
        error instanceof Error &&
        error.message.startsWith('Unsafe executable path: ')
      ) {
        reason = error.message;
      }
    }
  }

  const location = darwin ? 'system or Homebrew' : 'system';
  const hint = `Install ${command} in a trusted ${location} binary directory.`;
  throw new Error(!darwin && reason ? reason + '. ' + hint : hint);
}

/**
 * Builds the scrubbed environment for a provider child process, copying only allowlisted host
 * variables for `request.command` plus `ABX_SECRET_<n>` entries from `request.environment`.
 */
const providerEnvironment = (
  request: ProviderProcess,
  path: string,
  home: string,
  os: HostTarget['os'],
) => {
  const entries = new Map<string, string>([
    ['HOME', home],
    ['PATH', path],
  ]);
  const providerVars =
    Object.entries(PROVIDER_ENV_NAMES).find(([name]) => name === request.command)?.[1] ?? [];
  const names = SAFE_ENV_NAMES.concat(providerVars);
  if (os === 'linux') {
    entries.set('LANG', 'C.UTF-8');
  } else {
    names.unshift('LANG', 'LC_ALL');
  }

  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) {
      entries.set(name, value);
    }
  }

  for (const [name, value] of Object.entries(request.environment ?? {})) {
    if (/^ABX_SECRET_[0-9]+$/u.test(name)) {
      entries.set(name, value);
    }
  }

  return Object.fromEntries(entries);
};

/**
 * Constructs the error thrown when no unlocked Linux desktop Secret Service is reachable on the
 * current session bus.
 */
function unavailableKeyring(): Error {
  return new Error('An unlocked desktop Secret Service is unavailable. ' + KEYRING_HINT);
}

/**
 * Constructs a sanitized error for a failed provider subprocess without exposing stdout or stderr.
 */
const commandFailed = (command: string): Error => {
  return new Error(`${command} could not complete the secret provider operation.`);
};
