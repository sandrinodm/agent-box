import { isCliError } from '../output/cli-error.ts';

/**
 * Exit status for a successful command.
 */
export const EXIT_SUCCESS = 0;

/**
 * Exit status for a failure while carrying out a well-formed command.
 */
export const EXIT_FAILURE = 1;

/**
 * Exit status for a malformed invocation: an unknown command, option or argument.
 */
export const EXIT_USAGE = 2;

/**
 * Exit status for any failure abx itself reports during a one-shot launch, including a usage error,
 * so a caller can tell it apart from the guest command's own status.
 */
export const EXIT_LAUNCH_FAILURE = 125;

/**
 * A malformed invocation. The CLI reports it like any other error and exits with `EXIT_USAGE`.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * A Linux host refusal uses the same pre-execution status as a failed one-shot launch.
 */
export const exitStatus = (error: unknown): number => {
  if (isCliError(error) && error.exitCode !== undefined) {
    return error.exitCode;
  }

  return error instanceof UsageError ? EXIT_USAGE : EXIT_FAILURE;
};
