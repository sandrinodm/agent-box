import { readFileSync } from 'node:fs';

import type { LiveSocketsPayload } from '../types.ts';

/**
 * Default Linux procfs table listing active Unix domain sockets.
 */
const DEFAULT_PROC_NET_UNIX_PATH = '/proc/net/unix';

/**
 * Hex flags column value (`SO_ACCEPTCON`) identifying a listening Unix domain socket.
 */
const LISTENING_SOCKET_FLAGS = '00010000';

/**
 * Zero-based column index of the flags field in `/proc/net/unix`.
 */
const FLAGS_COLUMN_INDEX = 3;

/**
 * Zero-based column index of the bound socket path in `/proc/net/unix`.
 */
const PATH_COLUMN_INDEX = 7;

/**
 * Splits `/proc/net/unix` content into lines.
 */
const LINE_SPLIT_PATTERN = /\r?\n/u;

/**
 * Splits a `/proc/net/unix` row into whitespace-delimited columns.
 */
const FIELD_SPLIT_PATTERN = /\s+/u;

/**
 * Extracts listening Unix domain socket paths starting with `prefix` from the text contents of
 * `/proc/net/unix`.
 *
 * Matches rows whose fourth whitespace-delimited column equals `00010000` (`SO_ACCEPTCON`) and
 * whose eighth column starts with `prefix`.
 */
export function parseListeningSockets(procNetUnix: string, prefix: string): Array<string> {
  const sockets: Array<string> = [];
  for (const line of procNetUnix.split(LINE_SPLIT_PATTERN)) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }

    const columns = trimmed.split(FIELD_SPLIT_PATTERN);
    const flags = columns[FLAGS_COLUMN_INDEX];
    const socketPath = columns[PATH_COLUMN_INDEX];
    if (
      flags === LISTENING_SOCKET_FLAGS &&
      socketPath !== undefined &&
      socketPath.startsWith(prefix)
    ) {
      sockets.push(socketPath);
    }
  }

  return sockets;
}

/**
 * Queries listening terminal sockets from `procPath` (defaults to `/proc/net/unix`).
 *
 * When `payload.exactPath` is provided, returns `0` if that socket is listening or `1` otherwise.
 * Otherwise writes each matching socket path followed by a newline to stdout and returns `0`.
 */
export function queryLiveSockets(
  payload: LiveSocketsPayload,
  procPath: string = DEFAULT_PROC_NET_UNIX_PATH,
): number {
  const procText = readFileSync(procPath, 'utf8');
  const sockets = parseListeningSockets(procText, payload.prefix);
  if (payload.exactPath !== undefined) {
    return sockets.includes(payload.exactPath) ? 0 : 1;
  }

  if (sockets.length > 0) {
    process.stdout.write(`${sockets.join('\n')}\n`);
  }

  return 0;
}
