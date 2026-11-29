import type { Backend } from './backend.ts';

import { machineArgs } from './backend.ts';

/**
 * Default numeric `uid:gid` of the unprivileged guest account used when `ExecOptions.user` is
 * omitted.
 */
const AGENT_USER = '1000:1000';

/**
 * Guest execution settings. The default user is the unprivileged box account.
 */
export type ExecOptions = {
  /**
   * Guest working directory passed via `--workdir`; omits the flag when undefined.
   */
  readonly cwd?: string;

  /**
   * Extra environment variables forwarded into the guest process as `--env KEY=VALUE` flags.
   */
  readonly env?: Readonly<Record<string, string>>;

  /**
   * UTF-8 text piped to the guest command's standard input; enables `-i` when defined.
   */
  readonly stdin?: string;

  /**
   * Guest `uid:gid` override passed to `--user`; defaults to `AGENT_USER`.
   */
  readonly user?: string;
};

/**
 * Settings for a buffered guest command managed by the host subprocess runner.
 */
export type BufferedExecOptions = ExecOptions & {
  /**
   * Override the default five-minute host deadline. Supply a positive timeout in milliseconds and a
   * trusted action label for host failures. The guest command receives neither value.
   */
  readonly host?: { readonly timeoutMs: number; readonly action: string };
};

/**
 * Exec options plus the stdin and terminal flags (`-i`, `-it`, `--stream`) chosen by the caller.
 */
export type ExecInvocation = ExecOptions & {
  /**
   * Flags placed before the guest command that select stdin forwarding and terminal allocation.
   */
  readonly mode: ReadonlyArray<string>;
};

/**
 * Builds a `smolvm machine exec` invocation from the machine name, guest command and options.
 */
export const execArgs = (
  backend: Backend,
  name: string,
  args: ReadonlyArray<string>,
  options: ExecInvocation,
): Array<string> => {
  const flags = ['--name', name, '--user', options.user ?? AGENT_USER, ...options.mode];
  if (options.cwd !== undefined) {
    flags.push('--workdir', options.cwd);
  }

  for (const [key, value] of Object.entries(options.env ?? {})) {
    flags.push('--env', `${key}=${value}`);
  }

  return machineArgs(backend, 'exec', [...flags, '--', ...args]);
};
