import type { HostTarget } from '@agent-box/host-platform';
import type { SpawnSyncReturns } from 'node:child_process';

import {
  currentAccount,
  checkStateFile,
  checkStateFilesystem,
  detectHostTarget,
  SUPPORTED_VERSION,
} from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import type { SmolvmHostLayout } from './host-layout.ts';

import { resolveHostLayout } from './host-layout.ts';
import { checkLinuxInstall } from './linux-install.ts';
import { RESTRICTED_NETWORK_BACKEND } from './machine-spec.ts';
import { escapeOutput } from './output.ts';

export { SUPPORTED_VERSION } from '@agent-box/host-platform';

/**
 * Identifies the engine and restricted network implementation admitted by the version probe.
 */
export const PINNED_BACKEND: BackendIdentity = {
  /**
   * VM command implementation selected by this adapter.
   */
  implementation: 'smolvm',

  /**
   * Exact output required of the selected executable.
   */
  version: SUPPORTED_VERSION,

  /**
   * Network implementation used by restricted credential probes.
   */
  network: RESTRICTED_NETWORK_BACKEND,
};

/**
 * Runtime identity supplied by a backend that can attest credential substitution.
 */
export type BackendIdentity = Readonly<{
  implementation: string;
  version: string;
  network: string;
}>;

/**
 * Default timeout in milliseconds for synchronous `smolvm` commands before killing with `SIGKILL`.
 */
const COMMAND_TIMEOUT_MS = 5 * 60_000;

/**
 * How long the readiness probe waits for `smolvm --version`.
 */
const PROBE_TIMEOUT_MS = 10_000;

/**
 * Maximum buffered output in MiB for a synchronous `smolvm` invocation.
 */
const COMMAND_OUTPUT_MIB = 2;

/**
 * Maximum buffer size in bytes passed to the subprocess runner.
 */
const COMMAND_OUTPUT_BYTES = COMMAND_OUTPUT_MIB * 1024 * 1024;

/**
 * Converts subprocess timeout settings into seconds for a diagnostic.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * SQLite can consult these files even when the database is opened read-only.
 */
const SQLITE_SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'];

/**
 * Standard macOS system locations searched after `~/.local/bin/smolvm` when `ABX_SMOLVM` is unset.
 */
const DARWIN_PATHS = ['/opt/homebrew/bin/smolvm', '/usr/local/bin/smolvm'];

/**
 * Captured UTF-8 output and the exit code of a finished command.
 */
export type CommandResult = {
  /**
   * Process exit status (`0` indicates success).
   */
  readonly code: number;

  /**
   * Captured UTF-8 standard output, bounded by `COMMAND_OUTPUT_BYTES`.
   */
  readonly stdout: string;

  /**
   * Captured UTF-8 standard error, bounded by `COMMAND_OUTPUT_BYTES`.
   */
  readonly stderr: string;
};

/**
 * Preserves the subprocess exit status independently of its user-facing diagnostic text.
 */
export class SmolvmCommandError extends Error {
  /**
   * Numeric exit status returned by smolvm.
   */
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * The resolved smolvm binary with the scrubbed environment every invocation runs in.
 */
export type Backend = SmolvmHostLayout & {
  readonly binary: string;

  /**
   * Credential evidence identity of the engine, present when the backend was opened from a checked
   * probe.
   */
  readonly identity?: BackendIdentity | undefined;
};

/**
 * Per-invocation overrides for `run`.
 */
type RunOptions = {
  /**
   * UTF-8 text written to the child process standard input.
   */
  readonly input?: string | undefined;

  /**
   * Timeout override in milliseconds; defaults to `COMMAND_TIMEOUT_MS`.
   */
  readonly timeout?: number | undefined;

  /**
   * Trusted action label to include when smolvm fails to run the command.
   */
  readonly action?: string | undefined;

  /**
   * Extra environment variables merged on top of the scrubbed `backend.env` for this call only.
   */
  readonly env?: Readonly<Record<string, string>>;
};

/**
 * Opens the binary from this invocation’s version probe. Standalone callers resolve and check
 * smolvm here. Invalid state paths and unsupported versions fail before any VM operation.
 */
export const openBackend = (
  target: HostTarget = detectHostTarget(),
  probe?: BackendProbe,
): Backend => {
  const checked = probe ?? checkBackend(target, COMMAND_TIMEOUT_MS);
  if (!checked.supported || checked.version !== SUPPORTED_VERSION || !checked.binary) {
    throw new Error(checked.error ?? `Expected ${SUPPORTED_VERSION}.`);
  }

  if (probe && target.os === 'linux') {
    checkLinuxInstall(checked.binary, currentAccount().homedir, target);
  }

  const layout = checked.layout ?? resolveHostLayout(target);
  checkStateDirectories(layout);
  return { ...layout, binary: checked.binary, identity: checked.identity };
};

/**
 * What a non-throwing smolvm check found: the binary it resolved, the version it reported, whether
 * that is `SUPPORTED_VERSION`, and, when not, why. `binary` and `version` are null when they could
 * not be read.
 */
export type BackendProbe = {
  /**
   * Credential evidence identity, supplied only by a successfully checked engine.
   */
  readonly identity?: BackendIdentity | undefined;

  /**
   * The resolved smolvm executable, or null when none was found.
   */
  readonly binary: string | null;

  /**
   * The escaped `smolvm --version` output, or null when it could not be read.
   */
  readonly version: string | null;

  /**
   * Whether the version is `SUPPORTED_VERSION`.
   */
  readonly supported: boolean;

  /**
   * Why smolvm is unusable, present only when it is.
   */
  readonly error?: string;

  /**
   * The layout used for a successful version check, retained for the subsequent open.
   */
  readonly layout?: SmolvmHostLayout;

  /**
   * The host layout could not be resolved before checking the executable.
   */
  readonly invalidConfiguration?: true;

  /**
   * An installed Linux launcher or one of its dependencies failed validation.
   */
  readonly unsafe?: true;
};

/**
 * Checks smolvm the way `openBackend` does, with a short timeout, and reports the outcome instead
 * of throwing. The error messages match the ones `openBackend` throws.
 */
export const probeBackend = (target: HostTarget = detectHostTarget()): BackendProbe =>
  checkBackend(target, PROBE_TIMEOUT_MS);

/**
 * Resolves the engine once and retains the same layout for every operation after the version check.
 */
const checkBackend = (target: HostTarget, timeout: number): BackendProbe => {
  let layout: SmolvmHostLayout;
  try {
    layout = resolveHostLayout(target);
    checkStateDirectories(layout);
  } catch (error) {
    return {
      binary: null,
      version: null,
      supported: false,
      invalidConfiguration: true,
      error: errorMessage(error),
    };
  }

  let binary: string;
  try {
    binary = resolveBinary(layout.env.HOME, target);
  } catch (error) {
    return { binary: null, version: null, supported: false, error: errorMessage(error) };
  }

  if (target.os === 'linux') {
    try {
      checkLinuxInstall(binary, layout.env.HOME, target);
    } catch (error) {
      return { binary, version: null, supported: false, unsafe: true, error: errorMessage(error) };
    }
  }

  const backend = { ...layout, binary };
  try {
    const result = run(backend, ['--version'], { timeout });
    requireSuccess('read smolvm version', result);
    const version = result.stdout.trim();
    if (version !== SUPPORTED_VERSION) {
      const error = `Expected ${SUPPORTED_VERSION}. Found ${escapeOutput(version)}.`;
      return { binary, version: escapeOutput(version), supported: false, error };
    }

    return { binary, version, supported: true, layout, identity: PINNED_BACKEND };
  } catch (error) {
    return { binary, version: null, supported: false, error: errorMessage(error) };
  }
};

/**
 * Check the effective root and its data and cache mounts. Report an uninitialized Linux database so
 * metadata queries can avoid starting the engine just to report an empty list. A `Backend` extends
 * the layout; naming both keeps it read in place, not copied into a bare layout.
 */
export function checkStateDirectories(layout: SmolvmHostLayout | Backend, create = false): boolean {
  checkStateFilesystem(layout.stateRoot, layout.os, create);
  const cache = checkStateFilesystem(layout.vmRunRoot, layout.os);
  const database = checkStateDatabase(layout.databasePath, layout.os);
  if (!database && cache && readdirSync(layout.vmRunRoot).length > 0) {
    throw new Error(
      'Machine state exists but the smolvm database is missing at ' + layout.databasePath,
    );
  }

  return database;
}

/**
 * Check the Linux SQLite database and any present sidecars for unsafe permissions or mounts. Return
 * false when the main Linux database is missing.
 */
export function checkStateDatabase(databasePath: string, os: SmolvmHostLayout['os']): boolean {
  const database = checkStateFile(databasePath, os);
  if (os === 'linux') {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      checkStateFile(databasePath + suffix, os);
    }
  }

  return database;
}

/**
 * The message of a probe failure.
 */
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'smolvm could not be checked.';

/**
 * Runs smolvm with bounded time and output and returns its exit code. Throws only when the process
 * cannot run or exceeds a bound.
 */
export const run = (
  backend: Backend,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): CommandResult => {
  const timeout = options.timeout ?? COMMAND_TIMEOUT_MS;
  const result = spawnSync(backend.binary, args, {
    encoding: 'utf8',
    cwd: '/',
    env: { ...backend.env, ...options.env },
    timeout,
    maxBuffer: COMMAND_OUTPUT_BYTES,
    killSignal: 'SIGKILL',
    input: options.input,
  });
  if (result.error || result.status === null) {
    const context = options.action === undefined ? '' : `Could not ${options.action}. `;
    throw new Error(context + runtimeFailure(result, timeout), { cause: result.error });
  }

  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

/**
 * Describe a subprocess failure using only runtime metadata. Error text and partial output can
 * contain launch arguments or guest data.
 */
const runtimeFailure = (result: SpawnSyncReturns<string>, timeout: number): string => {
  const error = result.error;
  const code = error && 'code' in error ? error.code : undefined;
  if (code === 'ETIMEDOUT') {
    return `smolvm timed out after ${timeout / MILLISECONDS_PER_SECOND} seconds.`;
  }

  if (code === 'ENOBUFS') {
    return `smolvm exceeded its ${COMMAND_OUTPUT_MIB} MiB output limit.`;
  }

  if (result.signal !== null) {
    return `smolvm was terminated by ${result.signal}.`;
  }

  if (result.pid === 0) {
    return 'smolvm could not start.';
  }

  return 'smolvm could not complete the command.';
};

/**
 * Builds a `smolvm machine` invocation, placing the state directory before the command's flags.
 */
export const machineArgs = (
  backend: Backend,
  command: string,
  args: ReadonlyArray<string>,
): Array<string> => {
  const query = command === 'ls' || command === 'status' || command === 'data-dir';
  return ['machine', command, ...stateArgs(backend, !query), ...args];
};

/**
 * Validate the state directories before passing them to the engine. Read-only queries never create
 * the root while preparing their arguments.
 */
export const stateArgs = (backend: Backend, create = true): Array<string> => {
  checkStateDirectories(backend, create);
  return backend.stateDir ? ['--state-dir', backend.stateDir] : [];
};

/**
 * Throws a bounded, escaped error naming the action when the command exited with a failure.
 */
export const requireSuccess = (action: string, result: CommandResult): void => {
  if (result.code !== 0) {
    throw commandError(action, result);
  }
};

/**
 * Describes a failed command with its exit code and escaped output.
 */
export const commandError = (action: string, result: CommandResult): Error => {
  const detail = result.stderr.trim() || result.stdout.trim();
  return new SmolvmCommandError(
    `Could not ${action} (exit ${result.code}). ${escapeOutput(detail)}`,
    result.code,
  );
};

/**
 * Locates the `smolvm` executable from `ABX_SMOLVM` or the fixed per-OS search paths, throwing if
 * an override is relative or no candidate exists.
 */
const resolveBinary = (home: string, target: HostTarget): string => {
  const override = process.env.ABX_SMOLVM;
  if (override !== undefined && !isAbsolute(override)) {
    throw new Error('ABX_SMOLVM must be an absolute executable path.');
  }

  const linux = target.os === 'linux';
  const system = linux ? ['/usr/local/bin/smolvm', '/opt/smolvm/smolvm'] : DARWIN_PATHS;
  const candidates = override ? [override] : [join(home, '.local/bin/smolvm'), ...system];
  for (const path of candidates) {
    if (linux) {
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
        return path;
      }
    } else {
      try {
        accessSync(path, constants.X_OK);
        return path;
      } catch {
        continue;
      }
    }
  }

  throw new Error('Could not find smolvm. Set ABX_SMOLVM to its absolute path.');
};
