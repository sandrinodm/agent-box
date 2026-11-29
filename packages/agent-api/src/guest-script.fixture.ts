import { runGuestCommand } from '@agent-box/guest/testing';

/**
 * Captured exit status and stderr returned by `runGuestScript`.
 */
export type GuestScriptResult = {
  /**
   * Process exit status, or `null` if terminated by signal.
   */
  readonly status: number | null;

  /**
   * Captured UTF-8 standard error output.
   */
  readonly stderr: string;
};

/**
 * Runs a guest CLI command on the host for a test. The `timeout` wrapper is dropped because macOS
 * has no such command, the test runtime stands in for the guest's Node, and the caller's
 * environment replaces the host's. Returns the exit status and captured stderr.
 */
export const runGuestScript = (
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): GuestScriptResult => {
  const result = runGuestCommand(command, { env });
  return { status: result.status, stderr: result.stderr };
};
