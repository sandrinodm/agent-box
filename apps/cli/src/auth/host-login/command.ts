import { HostGrantRejectedError } from '@agent-box/agent-api';
import { currentAccount, checkLinuxSystemPath, systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';

import type { HostLoginLookup } from '../../platform/host-login.ts';

import { settle } from '../../output/progress.ts';
import { DARWIN_BINS, hostLoginBinary, LINUX_CHILD_PATH } from '../../platform/host-login.ts';
import { checkLinuxClient, checkLinuxNative } from './linux-install.ts';

/**
 * Fixed working directory used for all native host-login subprocesses so relative paths cannot
 * resolve into a workspace.
 */
const CALLED_FROM = '/';

/**
 * Maximum stdout and stderr bytes captured from a native host-login subprocess before aborting.
 */
const OUTPUT_LIMIT_BYTES = 256 * 1024;

/**
 * Timeout in milliseconds for non-interactive native credential reads, refreshes and SQLite
 * queries.
 */
const COMMAND_TIMEOUT_MS = 35_000;

/**
 * Timeout in milliseconds for interactive native browser or device-code login flows.
 */
const LOGIN_TIMEOUT_MS = 15 * 60_000;

/**
 * Matches OAuth error tokens in native stderr that indicate a permanently revoked or reused refresh
 * grant.
 */
const REVOKED_GRANT =
  /\b(?:invalid_(?:grant|refresh_token)|refresh_token_(?:reused|expired|invalidated))\b/u;

/**
 * A fixed native invocation in a private home with an explicitly constructed environment.
 */
export type HostLoginCommand = HostLoginLookup & {
  readonly version: string;
  /**
   * The exact `--version` output the pinned release prints.
   */
  readonly versionOutput: string;
  readonly environment: Readonly<Record<string, string>>;
};

/**
 * Operations on the native host clients. Capture output never goes to the user's terminal.
 */
export type HostLoginRuntime = {
  /**
   * Runs the pinned native client interactively with inherited stdio to establish a new host login.
   */
  readonly login: (command: HostLoginCommand, args: ReadonlyArray<string>) => void;

  /**
   * Runs the pinned native client with piped stdio and returns its bounded private stdout.
   */
  readonly capture: (command: HostLoginCommand, args: ReadonlyArray<string>) => string;

  /**
   * Runs `node -e program -- <pinned binary> ...args` with bounded private stdout.
   */
  readonly captureProgram: (
    command: HostLoginCommand,
    program: string,
    args: ReadonlyArray<string>,
  ) => string;

  /**
   * Runs a read-only SQLite query against `path` using the system `sqlite3` binary and returns JSON
   * rows.
   */
  readonly readDatabase: (command: HostLoginCommand, path: string, query: string) => string;
};

/**
 * Runs only pinned, trusted native host clients and keeps credential stdout private and bounded.
 */
export const HOST_LOGIN_RUNTIME: HostLoginRuntime = {
  /**
   * Settles progress output and runs the pinned client interactively until login completes or times
   * out.
   */
  login: (command, args) => {
    const binary = pinnedBinary(command);
    // The native client owns the terminal now, so no spinner may draw over its prompts.
    settle();
    const result = spawnSync(binary, [...args], {
      cwd: CALLED_FROM,
      env: environment(command),
      stdio: 'inherit',
      timeout: LOGIN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    if (result.error !== undefined || result.status !== 0) {
      throw new Error(`Native ${command.owner} login failed. Retry the host login.`);
    }
  },
  /**
   * Verifies the pinned client version and captures its private stdout for `args`.
   */
  capture: (command, args) => capture(command, pinnedBinary(command), args),
  /**
   * Verifies the pinned client and system `node` helper, then executes `program` with the client
   * path as first argument.
   */
  captureProgram: (command, program, args) => {
    const binary = pinnedBinary(command);
    const node = helper(command, 'node');
    return capture(command, node, ['-e', program, '--', binary, ...args]);
  },
  /**
   * Executes a read-only batch SQLite query with `/dev/null` init and JSON output formatting.
   */
  readDatabase: (command, path, query) => {
    const args = ['-init', '/dev/null', '-readonly', '-batch', '-json', path, query];
    const sqlite = helper(command, 'sqlite3', ['/usr/bin']);
    return capture(command, command.target.os === 'darwin' ? '/usr/bin/sqlite3' : sqlite, args);
  },
};

/**
 * Spawns `binary` from `/` with a sanitized environment and bounded private pipes. Throws
 * `HostGrantRejectedError` when stderr reports a revoked grant, or a generic retryable error
 * otherwise.
 */
const capture = (
  command: HostLoginCommand,
  binary: string,
  args: ReadonlyArray<string>,
): string => {
  const result = spawnSync(binary, [...args], {
    cwd: CALLED_FROM,
    env: environment(command),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: OUTPUT_LIMIT_BYTES,
    killSignal: 'SIGKILL',
  });
  if (result.error === undefined && result.status === 0) {
    return result.stdout;
  }

  if (result.stderr && REVOKED_GRANT.test(result.stderr)) {
    throw new HostGrantRejectedError(
      `The ${command.owner} grant was rejected. Create a new host login profile.`,
    );
  }

  throw new Error(
    `Native ${command.owner} could not read or refresh this login. Retry the operation.`,
  );
};

/**
 * Resolve the client and all native helpers used by its adapter without reading a grant or running
 * the executable. Linux profile selection performs this check on existing installations too.
 */
export function installedClient(command: HostLoginCommand): string {
  const binary = hostLoginBinary(command);
  if (command.target.os === 'linux') {
    checkLinuxClient(binary, command);
    if (command.helper === 'node') {
      helper(command, 'node');
    } else if (command.helper === 'sqlite3') {
      helper(command, 'sqlite3', ['/usr/bin']);
    }
  }

  return binary;
}

/**
 * Resolves the trusted native binary and verifies its `--version` output matches the pinned release
 * exactly.
 */
const pinnedBinary = (command: HostLoginCommand): string => {
  const binary = installedClient(command);
  const output = capture(command, binary, ['--version']).trim();
  if (output !== command.versionOutput) {
    throw new Error(`Install ${command.owner} ${command.version} for host authentication.`);
  }

  return binary;
};

/**
 * Builds the sanitized child environment for a native invocation, validating Linux system PATH
 * directories first.
 */
const environment = (command: HostLoginCommand) => {
  const linux = command.target.os === 'linux';
  if (linux) {
    for (const directory of LINUX_CHILD_PATH.split(':')) {
      checkLinuxSystemPath(directory, command.target, currentAccount().uid);
    }
  }

  const base = {
    ...command.environment,
    PATH: linux ? LINUX_CHILD_PATH : DARWIN_BINS.join(':'),
    LANG: linux ? 'C.UTF-8' : 'en_US.UTF-8',
    RUST_LOG: 'off',
  };
  if (linux) {
    return { ...base, NODE_OPTIONS: '--no-global-search-paths' };
  }

  return base;
};

/**
 * A helper has only system roots and must be a native executable on Linux.
 */
const helper = (
  command: HostLoginCommand,
  name: string,
  directories?: ReadonlyArray<string>,
): string => {
  const binary =
    command.target.os === 'linux' && name === 'sqlite3'
      ? systemToolPath('/usr/bin/sqlite3', command.target.os)
      : hostLoginBinary(command, name, directories);
  if (command.target.os === 'linux') {
    checkLinuxNative(binary, command.target);
  }

  return binary;
};
