import type { HostTarget } from '@agent-box/host-platform';
import type { BackendProbe, Smolvm, Vm } from '@agent-box/smolvm';

import { createSmolvm } from '@agent-box/smolvm';

import type { BackendOperation, BackendOutcome } from '../output/diagnostics.ts';

import { CliError, isCliError } from '../output/cli-error.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';

/**
 * Reports a smolvm failure with its code, keeping the message and cause. A failure that already has
 * a code passes through.
 */
const backendFailure = (error: unknown): Error => {
  if (isCliError(error)) {
    return error;
  }

  return new CliError('backend-failed', error instanceof Error ? error.message : 'smolvm failed.', {
    cause: error,
  });
};

/**
 * Records the start before entering synchronous backend code, so a stalled call is visible on disk.
 */
const traceOperation = <T>(
  operation: BackendOperation,
  action: () => T,
  summarize?: (result: T) => BackendOutcome,
): T => {
  recordDiagnostic({ event: 'backend-start', operation });
  const started = Date.now();
  let result: T;
  try {
    result = action();
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - started);
    const exitCode =
      error instanceof Error && 'exitCode' in error && typeof error.exitCode === 'number'
        ? error.exitCode
        : undefined;
    recordDiagnostic({ event: 'backend-failed', operation, durationMs, exitCode }, error);
    throw error;
  }

  const durationMs = Math.max(0, Date.now() - started);
  recordDiagnostic({
    event: 'backend-finish',
    operation,
    durationMs,
    outcome: summarize?.(result),
  });
  return result;
};

/**
 * Tracks the host's single version probe, including a refusal that returns normally.
 */
export const traceBackendProbe = (action: () => BackendProbe): BackendProbe =>
  traceOperation('probe', action, (result) => {
    if (result.supported) {
      return { probe: 'supported' };
    }

    if (result.invalidConfiguration) {
      return { probe: 'invalid-configuration' };
    }

    if (result.binary === null) {
      return { probe: 'binary-unavailable' };
    }

    return { probe: result.version === null ? 'version-unreadable' : 'version-mismatch' };
  });

/**
 * Translates failures from a traced VM operation into the command's public error code.
 */
const guarded = <T>(
  operation: keyof Smolvm | keyof Vm,
  action: () => T,
  summarize?: (result: T) => BackendOutcome,
): T => {
  try {
    return traceOperation(operation, action, summarize);
  } catch (error) {
    throw backendFailure(error);
  }
};

/**
 * Wraps a VM so that its failures carry the `backend-failed` code.
 */
export const guardVm = (vm: Vm): Vm => ({
  start: (env) => guarded('start', () => vm.start(env)),
  refreshCredential: (binding, env) =>
    guarded('refreshCredential', () => vm.refreshCredential(binding, env)),
  removeCredential: (binding) => guarded('removeCredential', () => vm.removeCredential(binding)),
  stop: (options) => guarded('stop', () => vm.stop(options)),
  exec: (args, options) =>
    guarded(
      'exec',
      () => vm.exec(args, options),
      (result) => ({ exitCode: result.code }),
    ),
  copyTo: (source, destination) => guarded('copyTo', () => vm.copyTo(source, destination)),
  copyFrom: (source, destination, limitBytes) =>
    guarded('copyFrom', () => vm.copyFrom(source, destination, limitBytes)),
  invocation: (args, options, terminal) =>
    guarded('invocation', () => vm.invocation(args, options, terminal)),
});

/**
 * Wraps the smolvm backend so that its failures carry the `backend-failed` code.
 */
export const guardSmolvm = (backend: Smolvm): Smolvm => ({
  identity: backend.identity,
  create: (name, spec) => guarded('create', () => backend.create(name, spec)),
  machine: (name) => guardVm(backend.machine(name)),
  list: () =>
    guarded(
      'list',
      () => backend.list(),
      (machines) => ({ machineCount: machines.length }),
    ),
  status: (name) =>
    guarded(
      'status',
      () => backend.status(name),
      (machine) => ({ machineState: machine?.state ?? 'missing' }),
    ),
  networkEvidence: (status) => guarded('networkEvidence', () => backend.networkEvidence(status)),
  pack: (name, output) => guarded('pack', () => backend.pack(name, output)),
  delete: (name) => guarded('delete', () => backend.delete(name)),
  setLabel: (name, label, value) => guarded('setLabel', () => backend.setLabel(name, label, value)),
  disableNetwork: (name, step) =>
    guarded('disableNetwork', () => backend.disableNetwork(name, step)),
});

/**
 * Opens the probed backend with the configured state directory. Invalid backend configuration fails
 * as `backend-unsupported`; subsequent operations report `backend-failed`.
 */
export const openSmolvm = (target?: HostTarget, probe?: BackendProbe): Smolvm => {
  let backend: Smolvm;
  try {
    backend = createSmolvm(target, probe);
  } catch (error) {
    throw new CliError(
      'backend-unsupported',
      error instanceof Error ? error.message : 'smolvm is unavailable.',
    );
  }

  return guardSmolvm(backend);
};
