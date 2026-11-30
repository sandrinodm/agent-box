import { systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Absolute system Git path. Repository or shell configuration cannot select a different binary.
 */
export const GIT_BINARY = '/usr/bin/git';

/**
 * Wall-clock limit in seconds passed to `/usr/bin/timeout` for each host Git command.
 */
const COMMAND_TIMEOUT_SECONDS = 60;

/**
 * Grace period in seconds between SIGTERM and SIGKILL enforced by `/usr/bin/timeout`.
 */
const TERMINATION_GRACE_SECONDS = 2;

/**
 * Outer Node `spawnSync` timeout in milliseconds, slightly above the `timeout(1)` deadline. Where
 * `/usr/bin/timeout` is absent (macOS before version 27) it is the only deadline and kills the
 * spawned process with SIGKILL.
 */
const PROCESS_TIMEOUT_MS = 65_000;

/**
 * Absolute path to the system `timeout` utility used to bound host Git processes. Linux requires
 * it. macOS ships it from version 27; older releases lack it and their SIP-protected paths cannot
 * be extended, so there Git runs directly and relies on the `spawnSync` timeout alone. A hung Git's
 * child processes are then not killed as a group.
 */
const TIMEOUT_BINARY = '/usr/bin/timeout';

/**
 * Leading arguments passed to `timeout(1)` to enforce `COMMAND_TIMEOUT_SECONDS` with SIGKILL
 * fallback.
 */
const DEADLINE_ARGS = ['-k', String(TERMINATION_GRACE_SECONDS), String(COMMAND_TIMEOUT_SECONDS)];

/**
 * Maximum stdout/stderr buffer size in bytes captured from a single host Git process.
 */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Bounded exit status and captured text streams returned by `gitResult`.
 */
export type GitCommandResult = {
  /**
   * Process exit code, or `null` when execution timed out, was signaled, or could not spawn.
   */
  readonly code: number | null;

  /**
   * Captured UTF-8 standard output from Git.
   */
  readonly text: string;

  /**
   * Captured UTF-8 standard error from Git.
   */
  readonly stderr: string;
};

/**
 * Git configuration common to host and staging commands. File transport is opted in at fetch.
 */
export const GIT_CONFIG_ARGS = [
  '--no-pager',
  '-c',
  'safe.bareRepository=explicit',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.quotePath=true',
  '-c',
  'core.protectHFS=true',
  '-c',
  'core.protectNTFS=true',
  '-c',
  'core.commitGraph=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'transfer.fsckObjects=true',
  '-c',
  'fetch.fsckObjects=true',
];

/**
 * Sanitized environment passed to host and staging Git processes.
 */
export type GitEnvironment = {
  /**
   * Fixed system binary search path without user overrides.
   */
  readonly PATH: string;

  /**
   * POSIX locale for deterministic Git output and sorting.
   */
  readonly LC_ALL: string;

  /**
   * Disables user-level Git configuration files.
   */
  readonly GIT_CONFIG_GLOBAL: string;

  /**
   * Disables system-level Git configuration files.
   */
  readonly GIT_CONFIG_SYSTEM: string;

  /**
   * Ignores system-wide `.gitattributes` files.
   */
  readonly GIT_ATTR_NOSYSTEM: string;

  /**
   * Prevents Git LFS smudge filters from running during checkout or diff.
   */
  readonly GIT_LFS_SKIP_SMUDGE: string;

  /**
   * Prevents Git from prompting interactively on a terminal.
   */
  readonly GIT_TERMINAL_PROMPT: string;

  /**
   * Ignores Git object replacement refs.
   */
  readonly GIT_NO_REPLACE_OBJECTS: string;

  /**
   * Disables on-demand fetching of missing partial-clone objects.
   */
  readonly GIT_NO_LAZY_FETCH: string;

  /**
   * Prevents read-only commands from taking optional index locks.
   */
  readonly GIT_OPTIONAL_LOCKS: string;

  /**
   * Fixed author name for internal commits created by `agent-box`.
   */
  readonly GIT_AUTHOR_NAME: string;

  /**
   * Fixed author email for internal commits created by `agent-box`.
   */
  readonly GIT_AUTHOR_EMAIL: string;

  /**
   * Fixed committer name for internal commits created by `agent-box`.
   */
  readonly GIT_COMMITTER_NAME: string;

  /**
   * Fixed committer email for internal commits created by `agent-box`.
   */
  readonly GIT_COMMITTER_EMAIL: string;

  /**
   * Optional isolated object directory override for staging operations. Left `undefined` when
   * unset, and the spawned process then receives no such variable.
   */
  readonly GIT_OBJECT_DIRECTORY?: string | undefined;

  /**
   * Optional tree object ID supplying `.gitattributes` rules instead of the worktree. Left
   * `undefined` when unset, and the spawned process then receives no such variable.
   */
  readonly GIT_ATTR_SOURCE?: string | undefined;
};

/**
 * Build the replacement process environment. Optional paths apply only to isolated Git dirs. All
 * keys sit in one literal, so every runtime lists them in the same order.
 */
export const gitEnvironment = (objects = '', attributeTree = ''): GitEnvironment => {
  return {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'agent-box',
    GIT_AUTHOR_EMAIL: 'agent-box@localhost',
    GIT_COMMITTER_NAME: 'agent-box',
    GIT_COMMITTER_EMAIL: 'agent-box@localhost',
    GIT_OBJECT_DIRECTORY: objects === '' ? undefined : objects,
    GIT_ATTR_SOURCE: attributeTree === '' ? undefined : attributeTree,
  };
};

/**
 * Run Git with optional controlled object and attribute locations.
 */
export type GitLocation = {
  /**
   * Working directory passed to the spawned Git process.
   */
  readonly cwd: string;

  /**
   * Explicit `--git-dir` path when targeting a bare or staging repository.
   */
  readonly gitDir?: string;

  /**
   * Override for `GIT_OBJECT_DIRECTORY` when sharing an isolated object store.
   */
  readonly objects?: string;

  /**
   * Tree object ID passed via `GIT_ATTR_SOURCE` to override `.gitattributes` rules.
   */
  readonly attributeTree?: string;
};

/**
 * Pair a system tool with its arguments as a spawn command and argv. The tool runs under
 * `/usr/bin/timeout` whenever it exists and always on Linux, where its absence is reported as an
 * error. Only macOS before version 27 lacks it and runs the tool directly. Never throws on macOS.
 */
const boundedCommand = (
  tool: string,
  args: ReadonlyArray<string>,
): readonly [string, ReadonlyArray<string>] =>
  process.platform === 'darwin' && !existsSync(TIMEOUT_BINARY)
    ? [systemToolPath(tool), args]
    : [systemToolPath(TIMEOUT_BINARY), [...DEADLINE_ARGS, systemToolPath(tool), ...args]];

/**
 * Inspect a bounded Git result. `code` is null when execution or output capture fails.
 */
export const gitResult = (
  location: GitLocation,
  args: ReadonlyArray<string>,
  input = '',
): GitCommandResult => {
  const gitDir = location.gitDir ?? '';
  const prefix = gitDir ? [...GIT_CONFIG_ARGS, `--git-dir=${gitDir}`] : GIT_CONFIG_ARGS;
  const [command, argv] = boundedCommand(GIT_BINARY, [...prefix, ...args]);
  const result = spawnSync(command, argv, {
    cwd: location.cwd,
    env: gitEnvironment(location.objects, location.attributeTree),
    encoding: 'utf8',
    input,
    timeout: PROCESS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  // A spawn that never started (for example a missing binary) leaves both streams undefined at
  // runtime, although Node types them as strings. `code` is null then, and callers check it first.
  if (result.error !== undefined && result.status === null) {
    return { code: null, text: '', stderr: '' };
  }

  return { code: result.status, text: result.stdout, stderr: result.stderr };
};

/**
 * Return stdout from a successful, bounded Git command or throw a message safe for the terminal.
 */
export const git = (location: GitLocation, args: ReadonlyArray<string>, input = ''): string => {
  const result = gitResult(location, args, input);
  if (result.code !== 0) {
    const command = args[0] === '-c' ? args[2] : args[0];
    throw gitFailure(command ?? 'command', result.code);
  }

  return result.text;
};

/**
 * Run a fixed shell program with explicit inputs and the same execution limits as Git commands.
 * Returns null on a process failure or interrupted capture.
 */
export const runGitScript = (
  script: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
): number | null => {
  const [command, argv] = boundedCommand('/bin/sh', ['-c', script, 'abx', ...args]);
  const result = spawnSync(command, argv, {
    cwd,
    env: { ...gitEnvironment(), ...extraEnv },
    encoding: 'utf8',
    timeout: PROCESS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  return result.status;
};

/**
 * Give the exit status without exposing Git diagnostics from a repository to the terminal. A
 * process that never started because the Linux `timeout` utility is absent gets its own message.
 * The check is a plain existence test so that building the error can never throw.
 */
export const gitFailure = (command: string, code: number | null): Error =>
  new Error(
    code === null && process.platform === 'linux' && !existsSync(TIMEOUT_BINARY)
      ? `Git ${command} failed: the system timeout utility at ${TIMEOUT_BINARY} was not found.`
      : `Git ${command} failed (${gitFailureReason(code)}).`,
  );

/**
 * Formats a Git exit status into a short diagnostic suffix without leaking stderr output.
 */
const gitFailureReason = (code: number | null): string =>
  code === null ? 'process limit or unavailable Git' : `exit ${code}`;
