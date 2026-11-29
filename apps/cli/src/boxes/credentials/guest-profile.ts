import type { GuestProfile } from '@agent-box/agent-api';
import type { Vm } from '@agent-box/smolvm';

import { GUEST_HOME, isRecord } from '@agent-box/agent-api';
import { validateProfileName } from '@agent-box/auth';
import { escapeOutput } from '@agent-box/smolvm';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Lock } from '../../lock.ts';
import type { Box, PlannedBox } from '../state.ts';

import { storedAuthMode } from '../../agents.ts';
import { readPrivateJson } from '../../auth/host-login/store.ts';
import { guestProfileDirectory, lockPath } from '../../home.ts';
import { withLock } from '../../lock.ts';
import { CliError } from '../../output/cli-error.ts';
import {
  assertPrivateDirectory,
  makePrivateDirectory,
  writePrivateFile,
} from '../../private-files.ts';
import { boxCommand } from '../command-hint.ts';
import { guestFileTransferCommand } from './guest-file-transfer.ts';

/**
 * Maximum decoded size in bytes accepted for a guest login file transferred between host and guest.
 */
const MAX_TOKEN_BYTES = 32 * 1024;

/**
 * Maximum base64 character length corresponding to `MAX_TOKEN_BYTES`.
 */
const MAX_ENCODED_LENGTH = 4 * Math.ceil(MAX_TOKEN_BYTES / 3);

/**
 * Strict padded base64 pattern used to validate transferred and persisted guest login payloads.
 */
const TOKEN_ENCODING = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/**
 * Guest credential file descriptor provided by an agent's native login mode.
 */
type GuestFile = GuestProfile;

/**
 * Persisted reservation and payload state of a shared guest login profile on the host.
 */
type Profile = {
  /**
   * Box ID currently holding the profile reservation, or empty string when `phase` is `available`.
   */
  holder: string;

  /**
   * Lease lifecycle state tracking crash-safe handoff between host storage and the active guest.
   */
  phase: 'available' | 'installing' | 'active' | 'returning';

  /**
   * Base64-encoded guest credential payload stored on the host while not exclusively active in a
   * VM.
   */
  token: string;
};

/**
 * Host home path and lock provider used to serialize profile reads and writes across repositories.
 */
type Context = {
  /**
   * Host abx state directory where `profiles/guest/` and its lock files live.
   */
  home: string;

  /**
   * Native file lock implementation used to serialize profile handoffs.
   */
  lock: Lock;
};

/**
 * Target box and VM lifecycle callbacks required to install or return a guest login profile.
 */
type Machine = {
  /**
   * Box state identifying the holder ID, agent selection, and named profile.
   */
  box: Box;

  /**
   * Handle to execute guest file transfers and stop the machine after returning credentials.
   */
  vm: Vm;

  /**
   * Whether the VM was already running before the profile operation started.
   */
  running: boolean;

  /**
   * Starts the VM and re-verifies its policy before reading or writing guest credentials.
   */
  startVerified: () => void;
};

/**
 * Durably writes an updated profile state together with its immutable scope metadata.
 */
type Save = (profile: Profile) => void;

/**
 * Immutable identity stored alongside a guest profile to prevent cross-agent or cross-mode reuse.
 */
type Scope = {
  /**
   * Agent ID that owns the guest login file format.
   */
  agent: string;

  /**
   * Authentication provider bound to this profile.
   */
  provider: string;

  /**
   * Authentication mode name bound to this profile.
   */
  mode: string;

  /**
   * Validated user-chosen profile name.
   */
  name: string;

  /**
   * Fixed access boundary for shared guest profiles.
   */
  access: 'global';
};

/**
 * Constructs an unreserved profile state carrying the given base64-encoded credential payload.
 */
const available = (token: string): Profile => ({ holder: '', phase: 'available', token });

/**
 * Admits a named credential only to an explicitly selected, single-agent box.
 */
export const assertGuestProfile = (box: PlannedBox): void => {
  if (box.loginProfile) {
    profileFile(box);
  } else if (box.auth?.some((entry) => entry.from === 'native://global')) {
    throw new Error('The global login selection is missing its profile.');
  }
};

/**
 * Resolves the guest credential file descriptor for a single-agent, restricted, unbound box. Throws
 * when the box does not satisfy the isolation invariants required for shared guest profiles.
 */
const profileFile = (box: PlannedBox): GuestFile => {
  const [entry] = box.auth ?? [];
  if (
    !entry ||
    box.agents.length !== 1 ||
    box.auth?.length !== 1 ||
    entry.agent !== box.agents[0]
  ) {
    throw new Error('A named profile requires one explicitly selected agent and login.');
  }

  const mode = storedAuthMode(entry);
  const file = mode.kind === 'native-login' ? mode.guestProfile : undefined;
  if (!file || box.network.mode !== 'restricted' || box.bindings.length || box.revoking) {
    throw new Error(
      'A named profile requires a supported native login in a restricted, unbound box.',
    );
  }

  return file;
};

/**
 * Starts or resumes the profile owner under an exclusive, cross-repository lock.
 */
export const openGuestProfile = (
  ctx: Context,
  machine: Machine & { resumeStart?: () => void },
): void => {
  const { box, vm, running, startVerified, resumeStart } = machine;
  withProfile(ctx, box, (record, save, file) => {
    if (record.holder && record.holder !== box.id) {
      throw new CliError(
        'box-busy',
        'Login profile ' +
          box.loginProfile +
          ' is in use by abx-' +
          escapeOutput(record.holder) +
          '. See abx ls --all and stop that box first.',
      );
    }

    if (record.phase === 'returning') {
      throw new Error(`Finish returning the guest login profile with ${boxCommand(box, 'stop')}.`);
    }

    if (record.phase === 'available') {
      if (running) {
        throw new Error('A running box has no reservation for this guest login profile.');
      }

      save({ ...record, holder: box.id, phase: 'installing' });
    }

    if (running) {
      resumeStart?.();
    } else {
      startVerified();
    }

    if (record.phase !== 'active') {
      transfer(vm, file, 'write', record.token);
      save({ holder: box.id, phase: 'active', token: '' });
    }
  });
};

/**
 * Returns the latest guest login after quiescing its writer. Interrupted returns are retryable.
 */
export const stopGuestProfile = (ctx: Context, machine: Machine, quiesce: () => void): void => {
  const { box, vm, running, startVerified } = machine;
  withProfile(ctx, box, (record, save, file) => {
    if (record.holder !== box.id) {
      if (running) {
        throw new Error('A running box does not own its recorded guest login profile.');
      }

      return;
    }

    if (!running) {
      startVerified();
    }

    quiesce();
    let token = record.token;
    if (record.phase === 'active') {
      token = transfer(vm, file, 'read', '');
    }

    save({ holder: box.id, phase: 'returning', token });
    transfer(vm, file, 'write', '');
    vm.stop();
    save(available(token));
  });
};

/**
 * Keeps the box record available for profile recovery when smolvm cannot find its machine.
 */
export const assertGuestProfileReleased = (ctx: Context, box: Box): void => {
  if (!box.loginProfile) {
    return;
  }

  withProfile(ctx, box, (record) => {
    if (record.holder === box.id) {
      throw new CliError(
        'machine-missing',
        `The machine for box ${box.name} is missing and its guest login profile is still reserved.`,
        {
          hint:
            'Check ABX_SMOLVM_STATE_DIR or restore the original smolvm state, then run ' +
            `${boxCommand(box, 'stop')} to return the profile before removing the box.`,
        },
      );
    }
  });
};

/**
 * Ensures the private host profile directory exists, acquires the profile lock, loads or
 * initializes the stored profile, and runs `action` with a durable saver bound to the profile's
 * scope.
 */
const withProfile = (
  ctx: Context,
  box: Box,
  action: (profile: Profile, save: Save, file: GuestFile) => void,
): void => {
  const file = profileFile(box);
  assertPrivateDirectory(ctx.home);
  const entry = box.auth?.[0];
  if (!entry) {
    throw new Error('Missing profile login selection.');
  }

  const { agent, provider, mode } = entry;
  const name = validateProfileName(box.loginProfile ?? '');
  const scope: Scope = { agent, provider, mode, name, access: 'global' };
  const directory = guestProfileDirectory(ctx.home, agent, name);
  const guest = join(ctx.home, 'profiles', 'guest');
  for (const path of [dirname(guest), guest, dirname(directory), directory]) {
    makePrivateDirectory(path);
  }

  const path = join(directory, 'profile.json');
  withLock(ctx.lock, lockPath(ctx.home, 'profiles', 'guest', agent, name + '.lock'), () => {
    /**
     * Persists the next profile lease state along with its verified scope metadata.
     */
    const save = (next: Profile): void => saveProfile(path, { ...next, scope });
    const profile = lstatSync(path, { throwIfNoEntry: false })
      ? readProfile(path, scope)
      : available('');
    action(profile, save, file);
  });
};

/**
 * Checks that `value` is a strictly base64-encoded string whose decoded length does not exceed
 * `MAX_TOKEN_BYTES`.
 */
const validToken = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= MAX_ENCODED_LENGTH &&
  TOKEN_ENCODING.test(value) &&
  Buffer.from(value, 'base64').length <= MAX_TOKEN_BYTES;

/**
 * Reads and validates a persisted guest profile file against the expected scope metadata. Throws if
 * the scope does not match or the lease fields violate phase/holder invariants.
 */
const readProfile = (path: string, scope: Scope): Profile => {
  const value = readPrivateJson(path);
  if (isRecord(value)) {
    const stored = value.scope;
    if (
      !isRecord(stored) ||
      Object.entries(scope).some(([key, expected]) => stored[key] !== expected)
    ) {
      throw new Error(
        'The stored profile belongs to a different login selection or has invalid metadata.',
      );
    }

    const { holder, phase, token } = value;
    if (typeof holder === 'string' && validToken(token)) {
      if (phase === 'available' && holder === '') {
        return available(token);
      }

      if (holder && (phase === 'installing' || phase === 'active' || phase === 'returning')) {
        return { holder, phase, token };
      }
    }
  }

  throw new Error('Invalid guest login profile on disk.');
};

/**
 * Atomically and durably writes the serialized profile record with private file permissions.
 */
const saveProfile = (path: string, profile: Profile & { scope: Scope }): void => {
  writePrivateFile(path, JSON.stringify(profile), { durable: true });
};

/**
 * Runs the guest file-transfer helper inside the VM to read or write the base64 credential file.
 * Throws if the guest exits non-zero or returns an invalid base64 payload, preserving the lease.
 */
const transfer = (vm: Vm, file: GuestFile, action: 'read' | 'write', data: string): string => {
  const args = guestFileTransferCommand({
    action,
    home: GUEST_HOME,
    file,
    maxBytes: MAX_TOKEN_BYTES,
  });
  const result = action === 'write' ? vm.exec(args, { stdin: data }) : vm.exec(args);
  if (result.code !== 0 || !validToken(result.stdout)) {
    throw new Error(
      'Could not transfer the guest login file. The profile reservation was preserved.',
    );
  }

  return result.stdout;
};
