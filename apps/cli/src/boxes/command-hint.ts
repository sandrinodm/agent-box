import type { Box } from './state.ts';

/**
 * Format a command that addresses the same box from its owning workspace.
 */
export function boxCommand(box: Pick<Box, 'base' | 'name'>, verb: string): string {
  const prefix = box.base === null ? 'abx --no-git' : 'abx';
  return `${prefix} ${verb} ${box.name}`;
}

/**
 * Matches arguments that need no single-quoting when interpolated into a POSIX shell command hint.
 */
const SHELL_SAFE = /^[\w@%+=:,./-]+$/u;

/**
 * Quotes a word for display in a suggested shell command, leaving plain words unquoted.
 */
export function shellWord(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
