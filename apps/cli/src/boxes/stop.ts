import type { MachineStatus, Smolvm, Vm } from '@agent-box/smolvm';

import type { Host } from './host.ts';
import type { Box } from './state.ts';

import { GUEST_AGENT_UID, GUEST_ROOT_USER } from '../guest.ts';
import { CliError } from '../output/cli-error.ts';
import { notice } from '../output/terminal.ts';
import { verifyPolicy } from '../policy.ts';
import { boxCommand } from './command-hint.ts';
import { stopGuestProfile } from './credentials/guest-profile.ts';
import {
  assertBoxIdentity,
  assertStartable,
  inspectBox,
  machineName,
  requireMachine,
} from './machine.ts';
import { boxMounts, ensureTranscriptStore, markTranscriptSetupPending } from './transcripts.ts';

/**
 * Splits `ps` output lines into UID and command columns.
 */
const WHITESPACE = /\s+/u;

/**
 * Machine handle passed when returning a guest login profile, before `startVerified` is attached.
 */
type ProfiledBox = Omit<Parameters<typeof stopGuestProfile>[1], 'startVerified'>;

/**
 * Minimal host dependencies required to inspect, lock, and stop a box.
 */
type StopHost = Pick<Host, 'backend' | 'home' | 'lock'>;

/**
 * Whether the user chose to override the safety checks: stop a box that has active guest processes,
 * or force-stop one whose policy cannot be verified.
 */
export type StopOptions = {
  /**
   * Overrides active-process checks and allows force-stopping an unverified VM without syncing.
   */
  force: boolean;
};

/**
 * What a stop did: stopped a running box, found it already stopped, or force-stopped a running box
 * whose policy could not be verified.
 */
export type StopResult = 'stopped' | 'already-stopped' | 'force-stopped';

/**
 * Stops a verified machine, requiring an explicit override if a guest session is active. A box with
 * a guest login profile returns the login under the host profile lock first. Stopping a stopped box
 * succeeds.
 */
export const stopBox = (host: StopHost, saved: Box, options: StopOptions): StopResult => {
  const { backend } = host;
  const status = requireMachine(backend, saved);
  assertBoxIdentity(saved, status);
  const running = status.state === 'running';
  const done = running ? 'stopped' : 'already-stopped';
  if (!running) {
    assertStartable(status);
    if (!saved.loginProfile) {
      return done;
    }
  }

  const vm = backend.machine(machineName(saved));
  if (!hasVerifiedPolicy(backend, saved, status)) {
    if (running) {
      stopUnverifiedBox(vm, saved, options);
    }

    if (saved.loginProfile) {
      throw new CliError(
        'policy-mismatch',
        'The guest login profile remains reserved. ' +
          'Restore the recorded VM policy and retry the stop.',
      );
    }

    return running ? 'force-stopped' : done;
  }

  if (saved.loginProfile) {
    stopProfiledBox(host, { box: saved, vm, running }, options);
    return done;
  }

  requireIdleOrConfirmed(vm, saved, options);
  vm.stop();
  return done;
};

/**
 * Stops a box that holds a shared guest login profile, returning the credential under the profile
 * lock and killing guest agent processes first when `--force` is set.
 */
const stopProfiledBox = (host: StopHost, machine: ProfiledBox, options: StopOptions): void => {
  const { box, vm } = machine;
  /**
   * Recreates the transcript share if needed, starts the VM, and re-verifies its policy before
   * reading back the guest login file.
   */
  const startVerified = (): void => {
    ensureTranscriptStore(host.home, box);
    markTranscriptSetupPending(host.home, box);
    vm.start();
    inspectBox(host.backend, box);
  };
  stopGuestProfile(host, { ...machine, startVerified }, () => {
    requireIdleOrConfirmed(vm, box, options);
    if (!options.force) {
      return;
    }

    const killed = vm.exec(['pkill', '-KILL', '-u', GUEST_AGENT_UID], { user: GUEST_ROOT_USER });
    if (killed.code !== 0 && killed.code !== 1) {
      throw new Error('Could not stop guest processes before returning the guest login profile.');
    }
  });
};

/**
 * Throws a `box-busy` `CliError` when guest processes are still running and `--force` was not set.
 */
const requireIdleOrConfirmed = (vm: Vm, box: Box, options: StopOptions): void => {
  if (!options.force && hasLiveProcesses(vm)) {
    throw new CliError(
      'box-busy',
      `Box ${box.name} has active guest processes. Use ${boxCommand(box, 'stop')} --force to stop it.`,
    );
  }
};

/**
 * Returns true when the live machine matches the box's recorded network, credential, and mount
 * policy, swallowing verification failures as false.
 */
const hasVerifiedPolicy = (backend: Smolvm, box: Box, status: MachineStatus): boolean => {
  try {
    verifyPolicy(backend, status, {
      policy: box.network,
      bindings: box.bindings,
      mounts: boxMounts(box),
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * Force-stops a running VM whose policy cannot be verified, or throws `policy-mismatch` unless
 * `--force` was passed. Writes a warning notice before issuing the ungraceful stop.
 */
const stopUnverifiedBox = (vm: Vm, box: Box, options: StopOptions): void => {
  if (!options.force) {
    throw new CliError(
      'policy-mismatch',
      `Box ${box.name} has unverified network or host attachments. ` +
        `Use ${boxCommand(box, 'stop')} --force to force-stop it without syncing.`,
    );
  }

  notice(`Force-stopping ${box.name} without syncing. Guest writes may remain unflushed.`);
  vm.stop({ force: true });
};

/**
 * Queries the guest process table as root and reports whether any process runs under the agent UID
 * or is a `dtach` session holder. Throws if `ps` exits non-zero.
 */
const hasLiveProcesses = (vm: Vm): boolean => {
  const result = vm.exec(['ps', '-eo', 'uid=,comm='], { user: GUEST_ROOT_USER });
  if (result.code !== 0) {
    throw new Error('Could not check active guest processes. Use --force to stop anyway.');
  }

  const processes = result.stdout.split('\n');
  return processes.some((line) => {
    const [uid, command] = line.trim().split(WHITESPACE);
    return uid === GUEST_AGENT_UID || command === 'dtach';
  });
};
