import type { GuestCommandName, GuestCommandOptions, GuestCommandPayloads } from './types.ts';

/**
 * Grace period passed to `timeout --kill-after` before escalating from SIGTERM to SIGKILL when a
 * caller omits `options.killAfter`.
 */
const DEFAULT_KILL_AFTER = '1s';

/**
 * Fixed root-owned location of the bundled Node guest CLI inside every VM template.
 */
export const GUEST_CLI_PATH = '/usr/local/libexec/abx-guest';

/**
 * Fixed root-owned location of the POSIX dtach session wrapper inside every VM template.
 */
export const GUEST_SESSION_PATH = '/usr/local/libexec/abx-session';

/**
 * Builds a bounded `timeout ... node /usr/local/libexec/abx-guest <command> <json>` argv array.
 * Every payload is type-checked against its subcommand schema at compile time.
 */
export function guestCommand<Name extends GuestCommandName>(
  command: Name,
  payload: GuestCommandPayloads[Name],
  options: GuestCommandOptions,
): Array<string> {
  const { timeout, killAfter = DEFAULT_KILL_AFTER, nodeFlags = [] } = options;
  return [
    'timeout',
    '--kill-after=' + killAfter,
    timeout,
    'node',
    ...nodeFlags,
    GUEST_CLI_PATH,
    command,
    JSON.stringify(payload),
  ];
}

/**
 * Builds the inner dtach guest command that saves the cursor and leaves a clean-exit marker.
 */
export function sessionSaveCursorCommand(
  marker: string,
  command: ReadonlyArray<string>,
): Array<string> {
  return [GUEST_SESSION_PATH, 'save-cursor', marker, '--', ...command];
}

/**
 * Builds the outer guest command that replaces dtach's exit messages with abx farewell lines.
 */
export function sessionWrapCommand(
  socket: string,
  ended: string,
  detached: string,
  dtachCommand: ReadonlyArray<string>,
): Array<string> {
  return [GUEST_SESSION_PATH, 'wrap', socket, ended, detached, '--', ...dtachCommand];
}
