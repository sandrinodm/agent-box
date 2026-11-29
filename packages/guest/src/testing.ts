import type { SpawnSyncOptionsWithStringEncoding } from 'node:child_process';

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GUEST_CLI_PATH, GUEST_SESSION_PATH } from './command.ts';
import { GUEST_CLI_DIGEST, GUEST_CLI_SOURCE } from './generated/bundle.gen.ts';
import { GUEST_SESSION_DIGEST, GUEST_SESSION_SCRIPT } from './generated/session.gen.ts';

/**
 * Prefix for the per-process private temp directory storing extracted guest artifacts for tests.
 */
const TEMP_DIR_PREFIX = 'abx-guest-test-';

/**
 * Owner-only executable mode applied to cached test copies of embedded guest artifacts.
 */
const PRIVATE_EXECUTABLE_MODE = 0o700;

/**
 * GNU `timeout` flags that consume the following argv token as a separate argument.
 */
const TIMEOUT_FLAGS_WITH_ARGUMENT = new Set<string>(['-k', '--kill-after', '-s', '--signal']);

/**
 * Number of leading hex digest characters included in cached artifact filenames.
 */
const DIGEST_PREFIX_LENGTH = 16;

/**
 * Execution options for running a resolved `abx-guest` command locally during tests.
 */
export type GuestCommandTestOptions = {
  /**
   * Environment variables passed to the spawned guest process instead of `process.env`.
   */
  readonly env?: Readonly<Record<string, string>>;

  /**
   * Working directory in which to execute the guest command.
   */
  readonly cwd?: string;

  /**
   * Optional UTF-8 data delivered to the child process's standard input.
   */
  readonly stdin?: string;
};

/**
 * Captured process outcome returned by `runGuestCommand`.
 */
export type GuestCommandTestResult = {
  /**
   * Exit status returned by the child process, or `null` if terminated by signal.
   */
  readonly status: number | null;

  /**
   * Captured UTF-8 standard output.
   */
  readonly stdout: string;

  /**
   * Captured UTF-8 standard error.
   */
  readonly stderr: string;
};

/**
 * Host-executable program and arguments resolved from a guest argv array.
 */
export type ResolvedGuestTestCommand = {
  /**
   * Host executable path to invoke.
   */
  readonly program: string;

  /**
   * Argument vector passed to `program`.
   */
  readonly args: Array<string>;
};

let cacheDirectory: string | undefined;

/**
 * Cache mapping `<artifact>:<digest>` keys to materialized private files under `cacheDirectory`.
 */
const cachedArtifacts = new Map<string, string>();

/**
 * Translates a guest command argv array into a host-executable `{ program, args }` pair for tests.
 *
 * Strips any leading `timeout ... <duration>` wrapper, replaces `node` with `process.execPath`, and
 * substitutes `GUEST_CLI_PATH` and `GUEST_SESSION_PATH` with cached private files written to the OS
 * temporary directory. Throws an `Error` if no program remains after stripping `timeout`.
 */
export function resolveGuestTestCommand(command: ReadonlyArray<string>): ResolvedGuestTestCommand {
  const stripped = stripTimeoutPrefix(command);
  const first = stripped[0];
  if (first === undefined) {
    throw new Error('Guest test command must not be empty');
  }

  const cliFile = ensureCachedArtifact('abx-guest.cjs', GUEST_CLI_DIGEST, GUEST_CLI_SOURCE);
  const sessionFile = ensureCachedArtifact(
    'abx-session.sh',
    GUEST_SESSION_DIGEST,
    GUEST_SESSION_SCRIPT,
  );
  const mapped = stripped.map((arg, index) => {
    if (index === 0 && arg === 'node') {
      return process.execPath;
    }

    if (arg === GUEST_CLI_PATH) {
      return cliFile;
    }

    if (arg === GUEST_SESSION_PATH) {
      return sessionFile;
    }

    return arg;
  });
  const [program, ...args] = mapped;
  if (program === undefined) {
    throw new Error('Guest test command must not be empty');
  }

  return { program, args };
}

/**
 * Executes a `guestCommand(...)` argv array directly on the host using the embedded guest bundle.
 *
 * Returns the child exit status along with UTF-8 `stdout` and `stderr`.
 */
export function runGuestCommand(
  command: ReadonlyArray<string>,
  options?: GuestCommandTestOptions,
): GuestCommandTestResult {
  const { program, args } = resolveGuestTestCommand(command);
  const spawnOptions: SpawnSyncOptionsWithStringEncoding = { encoding: 'utf8' };
  if (options?.env !== undefined) {
    spawnOptions.env = { ...options.env };
  }

  if (options?.cwd !== undefined) {
    spawnOptions.cwd = options.cwd;
  }

  if (options?.stdin !== undefined) {
    spawnOptions.input = options.stdin;
  }

  const result = spawnSync(program, args, spawnOptions);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Removes a leading GNU `timeout [flags] <duration>` prefix so guest commands run on macOS hosts.
 */
function stripTimeoutPrefix(command: ReadonlyArray<string>): Array<string> {
  if (command[0] !== 'timeout') {
    return [...command];
  }

  let index = 1;
  while (index < command.length) {
    const token = command[index];
    if (token === undefined || !token.startsWith('-')) {
      break;
    }

    index += TIMEOUT_FLAGS_WITH_ARGUMENT.has(token) ? 2 : 1;
  }

  if (index < command.length) {
    index += 1;
  }

  return command.slice(index);
}

/**
 * Materializes an embedded guest artifact once per digest into a private `0700` file.
 */
function ensureCachedArtifact(fileName: string, digest: string, source: string): string {
  const key = `${fileName}:${digest}`;
  const existing = cachedArtifacts.get(key);
  if (existing !== undefined) {
    return existing;
  }

  const dir = ensureCacheDirectory();
  const filePath = join(dir, `${digest.slice(0, DIGEST_PREFIX_LENGTH)}-${fileName}`);
  writeFileSync(filePath, source, { encoding: 'utf8', mode: PRIVATE_EXECUTABLE_MODE });
  chmodSync(filePath, PRIVATE_EXECUTABLE_MODE);
  cachedArtifacts.set(key, filePath);
  return filePath;
}

/**
 * Creates the per-process private temp directory once and schedules cleanup on process exit.
 */
function ensureCacheDirectory(): string {
  if (cacheDirectory !== undefined) {
    return cacheDirectory;
  }

  const created = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
  cacheDirectory = created;
  process.once('exit', () => {
    rmSync(created, { recursive: true, force: true });
  });
  return created;
}
