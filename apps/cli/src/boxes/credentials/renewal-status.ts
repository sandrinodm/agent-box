import type { AgentName } from '@agent-box/agent-api';
import type { AgentSelection } from '@agent-box/auth';

import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Host } from '../host.ts';
import type { Box } from '../state.ts';

import { storedAuthMode } from '../../agents.ts';
import { lockPath } from '../../home.ts';
import {
  GROUP_OR_OTHER_ACCESS,
  isMissingFile,
  readPrivateFile,
  writePrivateFile,
} from '../../private-files.ts';
import { machineName, assertBoxIdentity } from '../machine.ts';
import { boxDirectory } from '../state.ts';

/**
 * Both record formats fit in a single bounded private file.
 */
const PRIVATE_READ = {
  /**
   * Longest accepted record, in bytes.
   */
  maxBytes: 128,

  /**
   * Require an owner-only record.
   */
  forbiddenMode: GROUP_OR_OTHER_ACCESS,

  /**
   * Disallow aliases to another private file.
   */
  singleLink: true,
};

/**
 * Parses the complete fixed-format delivery record.
 */
const OBSERVATION =
  /^(pending|delivered|provider-unavailable|authority-expired|delivery-unconfirmed|session-store) (\d+) (\d+)$/u;

/**
 * Identifies the process and descriptor which took the per-box lock.
 */
const OWNER = /^([1-9]\d*) (\d+)$/u;

/**
 * Matches an exclusive advisory flock in Linux procfs descriptor metadata.
 */
const EXCLUSIVE_FLOCK = /^lock:\s*\d+: FLOCK\s+ADVISORY\s+WRITE\s+/mu;

/**
 * Report an unconfirmed delivery after five missed one-minute polls.
 */
const POLL_OVERDUE_MS = 5 * 60_000;

/**
 * Nonsecret outcomes that a worker or foreground start can publish.
 */
type Observation =
  | 'pending'
  | 'delivered'
  | 'provider-unavailable'
  | 'authority-expired'
  | 'delivery-unconfirmed'
  | 'session-store';

/**
 * Identifies the verified binding types that can use a detached worker on this host.
 */
export function renewableSelection(entry: AgentSelection, host: Pick<Host, 'target'>): boolean {
  const mode = storedAuthMode(entry);
  return (
    mode.kind === 'host-login' ||
    (mode.kind === 'credential' && host.target?.os === 'linux' && entry.from.startsWith('pass://'))
  );
}

/**
 * Locates the native lock held from worker startup through its final poll.
 */
export function renewalLock(home: string, box: Pick<Box, 'workspaceId' | 'id'>): string {
  return lockPath(home, 'workspaces', box.workspaceId, box.id + '.renew.lock');
}

/**
 * Associates a Linux worker with its open lock descriptor. PID reuse alone cannot attest ownership.
 */
export function recordWorker(host: Host, box: Box, descriptor: number): void {
  if (host.target?.os === 'linux') {
    writePrivateFile(
      join(boxDirectory(host.home, box), 'renewal-worker'),
      process.pid + ' ' + descriptor,
      { durable: false },
    );
  }
}

/**
 * Saves only delivery state and times, under the box lock, in a box-specific private file.
 */
export function recordRenewal(
  host: Host,
  box: Box,
  agent: AgentName,
  result: { state: Observation; expiresAt?: number },
): void {
  if (host.target?.os === 'linux') {
    writePrivateFile(
      observationPath(host, box, agent),
      result.state + ' ' + Date.now() + ' ' + (result.expiresAt ?? 0),
      {
        durable: true,
      },
    );
  }
}

/**
 * Records which pass selections used the account store before starting or refreshing the VM.
 */
export function recordPassStore(host: Host, box: Box, agent: AgentName): void {
  recordRenewal(host, box, agent, { state: customPassStore() ? 'session-store' : 'pending' });
}

/**
 * A legacy or custom-store binding needs a foreground refresh before detached pass reads are safe.
 */
export function usesAccountStore(host: Host, box: Box, agent: AgentName): boolean {
  const observation = lastObservation(host, box, agent);
  return observation !== undefined && observation.state !== 'session-store' && !customPassStore();
}

/**
 * Public box report. Timestamps use Unix milliseconds and a null expiry means it is unknown.
 */
type RenewalReport = {
  /**
   * Workspace-local box name.
   */
  box: string;

  /**
   * Current backend state of the recorded machine.
   */
  machine: string;

  /**
   * Observed lock owner status.
   */
  worker: string;

  /**
   * Suggested recovery when a check needs attention.
   */
  action: string | null;

  /**
   * One public row per renewable selection.
   */
  credentials: Array<CredentialReport>;
};

/**
 * Provider observations expose the agent name, last check and known expiry.
 */
type CredentialReport = {
  /**
   * Built-in agent that owns the binding.
   */
  agent: AgentName;

  /**
   * Last observed delivery outcome, adjusted for expiry.
   */
  state: string;

  /**
   * Unix milliseconds of the last observation.
   */
  checkedAt: number | null;

  /**
   * Unix milliseconds of known native token expiry.
   */
  expiresAt: number | null;
};

/**
 * Reports Linux lock ownership and last delivery independently without resolving credentials.
 */
export function boxRenewalStatus(host: Host, box: Box): RenewalReport {
  let machine;
  try {
    machine = host.backend.status(machineName(box));
  } catch {
    // A logout can also take down the backend. The private worker lock is still observable.
    return renewalReport(host, box, 'unknown');
  }

  if (machine) {
    assertBoxIdentity(box, machine);
  }

  return renewalReport(host, box, machine?.state ?? 'missing');
}

/**
 * Combines kernel and provider observations even when the engine cannot report the VM state.
 */
function renewalReport(host: Host, box: Box, machineState: string): RenewalReport {
  const entries = box.auth?.filter((entry) => renewableSelection(entry, host)) ?? [];
  const worker =
    entries.length && host.target?.os === 'linux' ? workerState(host, box) : 'unmonitored';
  const credentials = entries.map((entry) => credentialReport(host, box, entry));
  const action = renewalAction(worker, machineState, credentials);
  return { box: box.name, machine: machineState, worker, action, credentials };
}

/**
 * Shows when recorded delivery is stale or a previously delivered token has expired.
 */
function credentialReport(host: Host, box: Box, entry: AgentSelection): CredentialReport {
  const observation = lastObservation(host, box, entry.agent);
  if (!observation) {
    const state = entry.from.startsWith('pass://') ? 'session-store' : 'pending';
    return { agent: entry.agent, state, checkedAt: null, expiresAt: null };
  }

  let state = observation.state;
  const now = Date.now();
  if (observation.expiresAt > 0 && observation.expiresAt <= now) {
    state = 'authority-expired';
  } else if (state === 'delivered' && now - observation.at > POLL_OVERDUE_MS) {
    state = 'delivery-unconfirmed';
  }

  return {
    agent: entry.agent,
    state,
    checkedAt: observation.at,
    expiresAt: observation.expiresAt || null,
  };
}

/**
 * Chooses a recovery action without accessing any provider.
 */
function renewalAction(
  worker: string,
  machine: string,
  credentials: Array<CredentialReport>,
): string | null {
  let action: string | null = null;
  if (
    credentials.some(
      ({ state }) => state === 'authority-expired' || state === 'provider-unavailable',
    )
  ) {
    action =
      'Restore access to the selected provider or renew the host login, then reopen the box.';
  } else if (worker === 'not-running' && machine === 'running') {
    action =
      'Stop the box to suspend its last credential. Reopen it to restart renewal and check the account logout policy.';
  } else if (worker === 'not-running' && machine === 'stopped') {
    action = 'Reopen the stopped box to start credential renewal.';
  } else if (credentials.some(({ state }) => state === 'session-store')) {
    action = 'Use abx auth refresh with the box and agent names in the original pass environment.';
  } else if (
    machine === 'unknown' ||
    machine === 'missing' ||
    worker === 'unknown' ||
    credentials.some(({ state }) => state === 'delivery-unconfirmed')
  ) {
    action = 'Check provider access and refresh from the owning workspace.';
  }

  return action;
}

/**
 * Verifies the kernel lock on the recorded private inode without contending with worker startup.
 */
function workerState(host: Host, box: Box): string {
  try {
    const owner = readPrivateFile(
      join(boxDirectory(host.home, box), 'renewal-worker'),
      PRIVATE_READ,
    );
    if (owner === undefined) {
      return 'not-running';
    }

    const match = OWNER.exec(owner);
    if (!match) {
      return 'unknown';
    }

    const proc = '/proc/' + match[1];
    const locked = lstatSync(renewalLock(host.home, box));
    const fd = statSync(proc + '/fd/' + match[2]);
    const info = readFileSync(proc + '/fdinfo/' + match[2], 'utf8');
    return locked.dev === fd.dev && locked.ino === fd.ino && EXCLUSIVE_FLOCK.test(info)
      ? 'running'
      : 'not-running';
  } catch (error) {
    return isMissingFile(error) ? 'not-running' : 'unknown';
  }
}

/**
 * Scopes delivery observations to the immutable box directory and built-in agent.
 */
function observationPath(host: Host, box: Box, agent: AgentName): string {
  return join(boxDirectory(host.home, box), 'renewal-' + agent);
}

/**
 * Rejects malformed, unsafe and oversized records before displaying their fields.
 */
function lastObservation(
  host: Host,
  box: Box,
  agent: AgentName,
): { state: string; at: number; expiresAt: number } | undefined {
  const content = readPrivateFile(observationPath(host, box, agent), PRIVATE_READ);
  if (content === undefined) {
    return undefined;
  }

  const match = OBSERVATION.exec(content);
  if (
    !match?.[1] ||
    !Number.isSafeInteger(Number(match[2])) ||
    !Number.isSafeInteger(Number(match[3]))
  ) {
    throw new Error('Invalid private renewal observation.');
  }

  return { state: match[1], at: Number(match[2]), expiresAt: Number(match[3]) };
}

/**
 * A detached lookup must not select an alternate store or GnuPG configuration.
 */
function customPassStore(): boolean {
  return ['PASSWORD_STORE_DIR', 'GNUPGHOME', 'XDG_CONFIG_HOME'].some(
    (key) => process.env[key] !== undefined,
  );
}
