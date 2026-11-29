import type { Backend, CommandResult } from './backend.ts';
import type { BufferedExecOptions, ExecOptions } from './exec.ts';

import { machineArgs, requireSuccess, run, SmolvmCommandError, stateArgs } from './backend.ts';
import { execArgs } from './exec.ts';
import { downloadFile, uploadFile } from './transfer.ts';

/**
 * The complete host invocation, with no credentials or unrelated host environment.
 */
export type Invocation = {
  /**
   * Absolute path to the validated `smolvm` executable.
   */
  readonly binary: string;

  /**
   * Complete argument vector starting with `machine exec`, ready to pass to `execFile` or `spawn`.
   */
  readonly args: ReadonlyArray<string>;

  /**
   * Scrubbed host environment (`HOME`, `LANG`, `PATH`) passed to the spawned `smolvm` process.
   */
  readonly env: Readonly<Record<string, string>>;
};

/**
 * A named VM with synchronous guest command and bounded file-transfer operations.
 */
export type Vm = {
  /**
   * Starts the machine. The environment carries credential values for its bindings and is never
   * echoed in an error.
   */
  readonly start: (env?: Readonly<Record<string, string>>) => void;

  /**
   * Replaces the value behind a named binding on a running machine.
   */
  readonly refreshCredential: (binding: string, env: Readonly<Record<string, string>>) => void;

  /**
   * Removes a named binding, so the guest's handle stops resolving.
   */
  readonly removeCredential: (binding: string) => void;

  /**
   * Stops the machine; passes `--force` when `options.force` is true and throws on failure.
   */
  readonly stop: (options?: { readonly force?: boolean }) => void;

  /**
   * Runs a command inside the guest synchronously and returns its exit code and captured output.
   */
  readonly exec: (args: ReadonlyArray<string>, options?: BufferedExecOptions) => CommandResult;

  /**
   * Copies a host file into the guest at `destination` with mode `0600` owned by `1000:1000`.
   */
  readonly copyTo: (source: string, destination: string) => void;

  /**
   * Streams a guest file into a new mode `0600` host file, failing if it exists or exceeds
   * `limitBytes`.
   */
  readonly copyFrom: (source: string, destination: string, limitBytes: number) => void;

  /**
   * Builds a `smolvm machine exec` invocation for terminal (`-it`) or streaming (`-i --stream`)
   * handoff without spawning a process.
   */
  readonly invocation: (
    args: ReadonlyArray<string>,
    options: ExecOptions,
    terminal: boolean,
  ) => Invocation;
};

/**
 * Binds the machine operations to one name. Nothing runs until a method is called.
 */
export const openMachine = (backend: Backend, name: string): Vm => {
  const target = ['--name', name];

  /**
   * Builds the `smolvm machine credentials <action>` argument list for this machine and binding.
   */
  const credentialArgs = (action: string, binding: string): Array<string> => {
    return ['machine', 'credentials', action, ...stateArgs(backend), ...target, binding];
  };
  return {
    start: (env = {}) => {
      const result = run(backend, machineArgs(backend, 'start', target), { env });
      if (Object.keys(env).length && result.code !== 0) {
        throw new SmolvmCommandError(
          'smolvm failed to start the credential-bound machine.',
          result.code,
        );
      }

      requireSuccess('start machine', result);
    },
    refreshCredential: (binding, env) => {
      const result = run(backend, credentialArgs('refresh', binding), { env });
      if (result.code !== 0) {
        throw new SmolvmCommandError('smolvm failed to refresh the named credential.', result.code);
      }
    },
    removeCredential: (binding) => {
      const result = run(backend, credentialArgs('remove', binding));
      if (result.code !== 0) {
        throw new SmolvmCommandError('smolvm failed to remove the named credential.', result.code);
      }
    },
    stop: (options = {}) => {
      const flags = options.force ? [...target, '--force'] : target;
      requireSuccess('stop machine', run(backend, machineArgs(backend, 'stop', flags)));
    },
    exec: (args, options = {}) => {
      const { stdin: input, host } = options;
      const mode = input === undefined ? [] : ['-i'];
      const command = execArgs(backend, name, args, { ...options, mode });
      return run(backend, command, { input, timeout: host?.timeoutMs, action: host?.action });
    },
    copyTo: (source, destination) => uploadFile(backend, name, source, destination),
    copyFrom: (source, destination, limitBytes) =>
      downloadFile(backend, name, { source, destination, limitBytes }),
    invocation: (args, options, terminal) => {
      const mode = terminal ? ['-it'] : ['-i', '--stream'];
      return {
        binary: backend.binary,
        args: execArgs(backend, name, args, { ...options, mode }),
        env: backend.env,
      };
    },
  };
};
