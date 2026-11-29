import type { Invocation } from '@agent-box/smolvm';

import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { isatty } from 'node:tty';

import { CliError } from '../output/cli-error.ts';

/**
 * A process-replacement bridge that preserves the controlling terminal and exit status.
 */
export type ReplaceProcess = (argvBlock: string, envBlock: string) => number;

/**
 * Reports whether interactive client I/O has a controlling terminal.
 */
export const isTerminal = (): boolean => {
  return isatty(0) && isatty(1);
};

/**
 * Replaces the CLI after its caller has released all locks and completed terminal setup.
 */
export const handoff = (invocation: Invocation, replace: ReplaceProcess): number => {
  const argv = [invocation.binary, ...invocation.args];
  const env = Object.entries(invocation.env).map(([key, value]) => `${key}=${value}`);
  return replace(argvBlock(argv), argvBlock(env));
};

/**
 * Runs an invocation to completion and returns its status. A one-shot launch uses it in place of
 * `handoff`, so abx is still there to report its own failures with a distinct status.
 */
export type RunProcess = (invocation: Invocation) => number;

/**
 * Runs the invocation through the native spawn-and-wait bridge, `abx_spawn_wait`. The child keeps
 * only the standard descriptors, SIGTERM and SIGHUP sent to abx are relayed to it, and so are
 * SIGINT and SIGQUIT sent with kill; those the terminal generates already reach the child through
 * the shared foreground process group. Returns the child's exit status, or 128 plus the signal that
 * killed it. Throws a `backend-failed` error when the child cannot be started.
 */
export const spawnAndWait = (invocation: Invocation, spawn: ReplaceProcess): number => {
  const argv = [invocation.binary, ...invocation.args];
  const env = Object.entries(invocation.env).map(([key, value]) => `${key}=${value}`);
  const status = spawn(argvBlock(argv), argvBlock(env));
  if (status < 0) {
    throw new CliError('backend-failed', `Could not run ${invocation.binary}.`);
  }

  return status;
};

/**
 * The shell's status base for a process killed by a signal: the status is this plus the signal
 * number.
 */
const SIGNAL_STATUS_BASE = 128;

/**
 * Runs the invocation with `spawnSync` as a child that shares abx's standard streams and working
 * directory, waits for it, and returns its exit status. A child killed by a signal yields 128 plus
 * the signal number, as a shell reports it. Throws a `backend-failed` error when the child cannot
 * be started. The compiled CLI uses `spawnAndWait` instead; this runner serves where the native
 * bridge is missing, as under bun, and does not relay a signal sent to abx alone.
 */
export const runAndWait: RunProcess = (invocation) => {
  const argv = [invocation.binary, ...invocation.args];
  const env = Object.entries(invocation.env).map(([key, value]) => `${key}=${value}`);
  checkNoNul(argv);
  checkNoNul(env);
  const result = spawnSync(invocation.binary, [...invocation.args], {
    env: { ...invocation.env },
    stdio: 'inherit',
  });
  if (result.error !== undefined) {
    throw new CliError('backend-failed', `Could not run ${invocation.binary}.`);
  }

  if (result.status !== null) {
    return result.status;
  }

  const signal = result.signal === null ? undefined : signalNumber(result.signal);
  if (signal === undefined) {
    throw new CliError('backend-failed', `${invocation.binary} ended without an exit status.`);
  }

  return SIGNAL_STATUS_BASE + signal;
};

/**
 * Looks up the number of a signal by name, such as 15 for SIGTERM.
 */
const signalNumber = (name: string): number | undefined => {
  const signals: Readonly<Record<string, number>> = constants.signals;
  return signals[name];
};

/**
 * Refuses a NUL byte, which cannot be passed in an argument or an environment value.
 */
const checkNoNul = (values: ReadonlyArray<string>): void => {
  for (const value of values) {
    if (value.includes('\0')) {
      throw new Error('An executable argument or environment value contains a NUL byte.');
    }
  }
};

/**
 * Joins values into a NUL-terminated block for the process-replacement bridge.
 */
const argvBlock = (values: ReadonlyArray<string>): string => {
  checkNoNul(values);
  return values.length > 0 ? values.join('\0') + '\0' : '';
};
