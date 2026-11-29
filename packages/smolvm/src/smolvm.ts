import type { HostTarget } from '@agent-box/host-platform';

import type { Backend, BackendIdentity, BackendProbe } from './backend.ts';
import type { MachineNetworkEvidence } from './machine-network.ts';
import type { MachineSpec } from './machine-spec.ts';
import type { Vm } from './machine.ts';
import type { MachineStatus } from './status.ts';

import {
  checkStateDirectories,
  commandError,
  machineArgs,
  openBackend,
  requireSuccess,
  run,
  stateArgs,
} from './backend.ts';
import { parseJson } from './json.ts';
import { readMachineNetwork } from './machine-network.ts';
import { createArgs, DISABLE_NETWORK_UPDATES, labelArgs } from './machine-spec.ts';
import { openMachine } from './machine.ts';
import { decodeStatus, isMissingMachine } from './status.ts';

/**
 * Upper bound in milliseconds for `smolvm pack create`, which compresses a full VM rootfs.
 */
const PACK_TIMEOUT_MS = 30 * 60_000;

/**
 * Interface to the tested smolvm command line. Metadata operations throw on backend failure.
 */
export type Smolvm = {
  /**
   * Backends without a known identity cannot authorize credential delivery.
   */
  readonly identity?: BackendIdentity | undefined;

  /**
   * Creates a new stopped machine named `name` from `spec`. Throws if `smolvm` exits non-zero.
   */
  readonly create: (name: string, spec: MachineSpec) => void;

  /**
   * Returns a handle bound to `name` for lifecycle, exec, and file-transfer commands.
   */
  readonly machine: (name: string) => Vm;

  /**
   * Lists all machines known to the backend, returning an empty array when the database does not
   * yet exist.
   */
  readonly list: () => Array<MachineStatus>;

  /**
   * Returns undefined when no machine has this name.
   */
  readonly status: (name: string) => MachineStatus | undefined;

  /**
   * Reads the persisted database record and, for a running machine, its launch config for policy
   * verification.
   */
  readonly networkEvidence: (status: MachineStatus) => MachineNetworkEvidence;

  /**
   * Exports a stopped machine into a portable `.smolmachine` pack at `output`.
   */
  readonly pack: (name: string, output: string) => void;

  /**
   * Force-deletes the named machine and its runtime state.
   */
  readonly delete: (name: string) => void;

  /**
   * Sets one label on an existing machine, replacing any earlier value.
   */
  readonly setLabel: (name: string, label: string, value: string) => void;

  /**
   * Removes all egress from a stopped machine. Supply a step to verify the record between updates.
   */
  readonly disableNetwork: (name: string, step?: 'reset-allow-list' | 'no-net') => void;
};

/**
 * Opens the pinned backend. Untested versions and invalid path overrides fail closed.
 */
export const createSmolvm = (target?: HostTarget, probe?: BackendProbe): Smolvm => {
  const backend = openBackend(target, probe);

  /**
   * Runs `smolvm machine update --name <name>` with `args` and throws on non-zero exit.
   */
  const update = (name: string, args: ReadonlyArray<string>): void => {
    const command = machineArgs(backend, 'update', ['--name', name, ...args]);
    requireSuccess('update machine', run(backend, command));
  };
  return {
    identity: backend.identity,
    create: (name, spec) => {
      const command = machineArgs(backend, 'create', createArgs(backend.os, name, spec));
      requireSuccess('create machine', run(backend, command));
    },
    machine: (name) => openMachine(backend, name),
    list: () => {
      if (!checkStateDirectories(backend)) {
        return [];
      }

      const result = run(backend, machineArgs(backend, 'ls', ['--json']));
      requireSuccess('list machines', result);
      const data = parseJson(result.stdout);
      if (!Array.isArray(data)) {
        throw new Error('smolvm returned an invalid machine list.');
      }

      return data.map(decodeStatus);
    },
    status: (name) => readStatus(backend, name),
    networkEvidence: ({ name, state }) =>
      readMachineNetwork({
        name,
        os: backend.os,
        stateRoot: backend.stateRoot,
        databasePath: backend.databasePath,
        vmRunRoot: backend.vmRunRoot,
        sqliteBinary: backend.sqliteBinary,
        running: state === 'running',
        dataDirectory: () => readDataDirectory(backend, name),
      }),
    pack: (name, output) => {
      const command = ['pack', 'create', ...stateArgs(backend), '--from-vm', name, '-o', output];
      requireSuccess('pack stopped machine', run(backend, command, { timeout: PACK_TIMEOUT_MS }));
    },
    delete: (name) => {
      const command = machineArgs(backend, 'delete', ['--name', name, '--force']);
      requireSuccess('delete machine', run(backend, command));
    },
    setLabel: (name, label, value) => update(name, labelArgs(label, value)),
    disableNetwork: (name, step) => {
      const [reset, offline] = DISABLE_NETWORK_UPDATES;
      if (step !== 'no-net') {
        update(name, reset);
      }

      if (step !== 'reset-allow-list') {
        update(name, offline);
      }
    },
  };
};

/**
 * Queries `smolvm machine status --json` for `name`, returning `undefined` when the state database
 * is uninitialized or `smolvm` reports `NOT_FOUND`.
 */
const readStatus = (backend: Backend, name: string): MachineStatus | undefined => {
  if (!checkStateDirectories(backend)) {
    return undefined;
  }

  const args = machineArgs(backend, 'status', ['--name', name, '--json', '--error-format', 'json']);
  const result = run(backend, args);
  if (result.code === 0) {
    const data = parseJson(result.stdout);
    return decodeStatus(data);
  }

  if (isMissingMachine(result.stderr)) {
    return undefined;
  }

  throw commandError('read machine status', result);
};

/**
 * Returns the trimmed host path reported by `smolvm machine data-dir` for `name`.
 */
const readDataDirectory = (backend: Backend, name: string): string => {
  const args = machineArgs(backend, 'data-dir', ['--name', name]);
  const result = run(backend, args);
  requireSuccess('read machine data directory', result);
  return result.stdout.trimEnd();
};
