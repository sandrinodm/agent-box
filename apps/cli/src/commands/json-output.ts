import { flag } from './flags.ts';

/**
 * The --json option of read commands. Their JSON goes to stdout and diagnostics to stderr.
 */
export const JSON_FLAG = flag('--json', 'Print machine-readable JSON on stdout.');

/**
 * Prints one JSON document on stdout, indented for readability.
 */
export const printJson = (value: unknown): void => {
  console.log(JSON.stringify(value, null, 2));
};
