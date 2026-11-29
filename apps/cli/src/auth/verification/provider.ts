import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';
import type { CredentialBinding, AgentSelection } from '@agent-box/auth';
import type { HostTarget } from '@agent-box/host-platform';
import type { VerifiedImage } from '@agent-box/images';
import type { BackendProbe, Smolvm } from '@agent-box/smolvm';

import { bindsCredential, GUEST_HOME } from '@agent-box/agent-api';
import {
  resolveCredentialEnvironment,
  selectCredentialBindings,
  guestEnvironment,
  selectedMode,
} from '@agent-box/auth';
import { systemToolPath } from '@agent-box/host-platform';
import {
  currentImageId,
  matchesImageDigest,
  readImageStatus,
  readVerifiedImage,
} from '@agent-box/images';
import { networkPolicy } from '@agent-box/network';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';

import type { Lock } from '../../lock.ts';
import type { AuthConfig } from '../config.ts';
import type { ProbedRoute, ProbePlan } from './probe-machine.ts';
import type { ReceiptHost } from './receipt.ts';

import { AGENTS } from '../../agents.ts';
import { lockPath } from '../../home.ts';
import { withLock } from '../../lock.ts';
import { failStep, step } from '../../output/progress.ts';
import { notice, printResult } from '../../output/terminal.ts';
import { readAuthConfig } from '../config.ts';
import { hostLoginLabel, refreshesOnDemand, resolveHostProfile } from '../host-login/profiles.ts';
import {
  acceptLiveCredential,
  rejectDummyCredential,
  removeProbeMachines,
  verifyRotation,
} from './probe-machine.ts';
import { authReceipt, readReceipt, revokeReceipt, writeReceipt } from './receipt.ts';
import { isTemplateId, withImageBuildLock, withTemplateAuthLock } from './template-lock.ts';

/**
 * Name prefix assigned to disposable auth-verification VMs.
 */
const PROBE_MACHINE_PREFIX = 'abx-auth-verify-';

/**
 * Number of concurrent probe machines booted for host-login modes so independent revocation can be
 * verified.
 */
const HOST_LOGIN_MACHINES = 2;

/**
 * Lead time in milliseconds before token expiry when a non-on-demand native client becomes eligible
 * to renew.
 */
const VENDOR_REFRESH_WINDOW_MS = 5 * 60_000;

/**
 * Maximum single sleep interval in seconds while waiting for a native client's refresh window.
 */
const MAX_SLEEP_SECONDS = 30;

/**
 * Milliseconds per second used to convert remaining wait time to `/bin/sleep` arguments.
 */
const MILLISECONDS_PER_SECOND = 1000;

/**
 * The host state, VM backend and lock primitives that credential verification needs.
 */
export type VerificationHost = {
  /**
   * Optional host OS/architecture override; defaults to the detected platform when omitted.
   */
  target?: HostTarget;

  /**
   * Absolute path to the CLI state home holding images, locks and verification receipts.
   */
  home: string;

  /**
   * VM backend used to create, start, inspect and delete disposable probe machines.
   */
  backend: Smolvm;

  /**
   * File-lock implementation serializing receipt updates and template verification.
   */
  lock: Lock;
};

/**
 * Resolves live credential environment variables for `bindings`, optionally forcing a token
 * rotation.
 */
type ProbeResolver = (bindings: Array<CredentialBinding>, force: boolean) => Record<string, string>;

/**
 * Test fixture overriding the user auth config and credential resolver during provider
 * verification.
 */
type ProbeFixture = {
  /**
   * Replacement auth configuration read instead of the on-disk user config.
   */
  config: AuthConfig;

  /**
   * Replacement credential resolver invoked instead of `probeResolver`.
   */
  resolve: ProbeResolver;
};

/**
 * Arguments for running the full multi-machine verification sequence against a verified template
 * image.
 */
type VerifyInMachinesOptions = {
  /**
   * VM backend that provisions and executes the probe machines.
   */
  backend: Smolvm;

  /**
   * Verified base template image being attested.
   */
  image: VerifiedImage;

  /**
   * Agent adapter whose pinned executable and install version are verified.
   */
  agent: AgentAdapter;

  /**
   * Credential-bound mode and probe specification to run.
   */
  route: ProbedRoute;

  /**
   * User auth selection entry matching `agent`.
   */
  entry: AgentSelection;

  /**
   * Resolver supplying initial and rotated credential values.
   */
  resolve: ProbeResolver;
};

/**
 * Checks a box’s immutable template by ID. Status supplies its observed active ID and digest
 * together so a concurrent image replacement cannot associate evidence with the wrong report.
 */
export const hasAuthEvidence = (
  host: ReceiptHost,
  template: string | Pick<VerifiedImage, 'id' | 'digest'>,
  agent: AgentAdapter,
  mode: AgentAuthMode,
): boolean => {
  if (!bindsCredential(mode)) {
    return false;
  }

  const id = typeof template === 'string' ? template : template.id;
  if (mode.probe === undefined || !isTemplateId(id)) {
    return false;
  }

  try {
    const digest = readReceipt(authReceipt(host, id, agent, mode));
    if (digest === undefined) {
      return false;
    }

    if (typeof template !== 'string') {
      const image = readVerifiedImage(host.home, AGENTS, host.target);
      return image.id === id && image.digest === template.digest && image.digest === digest;
    }

    return matchesImageDigest(host.home, id, digest);
  } catch {
    return false;
  }
};

/**
 * Looks up evidence for the current image using the read-only host version probe.
 */
export function activeAuthEvidence(
  home: string,
  target: HostTarget,
  probe: () => BackendProbe,
  image: Pick<VerifiedImage, 'id' | 'digest'> | undefined = readImageStatus(home),
): (agent: AgentAdapter, mode: AgentAuthMode) => boolean {
  if (!image) {
    return () => false;
  }

  const checked = probe();
  if (!checked.supported || !checked.binary || checked.version !== checked.identity?.version) {
    return () => false;
  }

  const host = { home, target, backend: { identity: checked.identity } };
  return (agent, mode) => hasAuthEvidence(host, image, agent, mode);
}

/**
 * Runs the configured agent's model probe in disposable VMs. All captured output stays private.
 */
export const verifyProvider = (
  host: VerificationHost,
  agent: AgentAdapter,
  fixture?: ProbeFixture,
): void => {
  const config = fixture?.config ?? readAuthConfig();
  const entry = config.agents.find((selection) => selection.agent === agent.id);
  if (!entry) {
    throw new Error(`Configure ${agent.id} authentication before verifying it.`);
  }

  const mode = selectedMode(entry, agent);
  if (!bindsCredential(mode)) {
    throw unverifiable();
  }

  const { probe } = mode;
  if (probe === undefined) {
    throw unverifiable();
  }

  const id = currentImageId(host.home);
  if (!id || !isTemplateId(id)) {
    throw new Error('Build an offline agent image before verifying authentication.');
  }

  const receipt = authReceipt(host, id, agent, mode);
  const { path } = receipt;
  // The template lock is held only around receipt changes, never across the probe itself.
  withLock(host.lock, lockPath(host.home, 'images', `${id}.${basename(path)}.lock`), () => {
    withTemplateAuthLock(host.lock, host.home, id, () => {
      revokeReceipt(path);
      revokeReceipt(receipt.previousPath);
    });
    const image = readVerifiedImage(host.home, AGENTS, host.target);
    if (image.id !== id) {
      throw new Error('Active image changed during verification. Retry.');
    }

    const resolve = fixture?.resolve ?? probeResolver(host);
    verifyInMachines({
      backend: host.backend,
      image,
      agent,
      route: { mode, probe },
      entry,
      resolve,
    });
    withImageBuildLock(host.lock, host.home, () =>
      withTemplateAuthLock(host.lock, host.home, id, () => {
        const current = readVerifiedImage(host.home, AGENTS, host.target);
        if (current.id !== id || current.digest !== image.digest) {
          throw new Error('The verified template changed.');
        }

        writeReceipt(receipt, image.digest);
      }),
    );
  });
  printResult(
    'Authentication',
    `Verified ${agent.id} ${mode.provider} ${mode.mode} for the active template.`,
  );
};

/**
 * Creates the default credential resolver for live verification, handling both on-demand rotation
 * and window-based native clients that only renew near expiry.
 */
const probeResolver = (host: VerificationHost): ProbeResolver => {
  let initial: string | undefined;
  return (bindings, force) => {
    const binding = bindings[0];
    const reference = binding?.reference;
    if (
      binding === undefined ||
      reference?.kind !== 'host-login' ||
      refreshesOnDemand(reference.client)
    ) {
      return resolveCredentialEnvironment(bindings, {
        resolveHostToken: (login) =>
          resolveHostProfile({ ...host, ...login, refresh: force }).token,
      });
    }

    const options = { ...host, ...reference };
    let grant = resolveHostProfile(options);
    if (!force) {
      initial = grant.token;
    } else if (grant.token === initial) {
      // This client renews only when approaching expiry. The template and login locks stay
      // available while waiting.
      step(`Wait for ${hostLoginLabel(reference.client)} to renew its token`);
      waitForNativeRefresh(hostLoginLabel(reference.client), grant.expiresAt);
      grant = resolveHostProfile(options);
      step('Finish verifying credential rotation and revocation');
    }

    return { [binding.env]: grant.token };
  };
};

/**
 * Sleeps in bounded intervals using `/bin/sleep` until `expiresAt` enters the client's native
 * refresh window. Throws if the sleep subprocess is interrupted.
 */
const waitForNativeRefresh = (client: string, expiresAt: number): void => {
  const window = expiresAt - VENDOR_REFRESH_WINDOW_MS + MILLISECONDS_PER_SECOND;
  notice(`Waiting for ${client}’s native refresh window at ${new Date(window).toISOString()}`);
  while (Date.now() < window) {
    const seconds = Math.min(
      MAX_SLEEP_SECONDS,
      Math.ceil((window - Date.now()) / MILLISECONDS_PER_SECOND),
    );
    const sleep = spawnSync(systemToolPath('/bin/sleep'), [String(seconds)], {
      stdio: 'ignore',
      env: {},
      cwd: '/',
    });
    if (sleep.status !== 0) {
      throw new Error(`Interrupted while waiting for ${client} to renew its token.`);
    }
  }
};

/**
 * Builds the error thrown when the selected auth mode has no host-side verification probe.
 */
const unverifiable = (): Error =>
  new Error('The selected mode has no host credential verification procedure.');

/**
 * Boots disposable probe VMs to verify placeholder rejection, live credential acceptance, and (for
 * host-login modes) in-place rotation and independent revocation, always cleaning up VMs
 * afterward.
 */
const verifyInMachines = ({
  backend,
  image,
  agent,
  route,
  entry,
  resolve,
}: VerifyInMachinesOptions): void => {
  const { mode } = route;
  const bindings = selectCredentialBindings([agent], 'restricted', [entry], () => true);
  const binding = bindings[0];
  if (!binding) {
    throw new Error('Missing verification binding or pinned executable.');
  }

  const expected = { name: binding.name, env: binding.env, host: binding.host };
  const plan: ProbePlan = {
    ...route,
    backend,
    image,
    executable: agent.executable ?? '/usr/local/bin/' + agent.id,
    pinnedVersion: agent.install.version,
    env: { ...guestEnvironment(agent, mode, entry), HOME: GUEST_HOME },
    binding: expected,
    expected: {
      policy: networkPolicy('restricted', [binding.host, ...(mode.hosts ?? [])]),
      bindings: [expected],
    },
  };
  const machines = mode.kind === 'host-login' ? HOST_LOGIN_MACHINES : 1;
  const names: Array<string> = [];
  let cleanedUp: boolean;
  try {
    for (let index = 0; index < machines; index++) {
      const name = PROBE_MACHINE_PREFIX + randomUUID();
      names.push(name);
      const which = machines > 1 ? ` (${index + 1}/${machines})` : '';
      step(`Boot a probe machine and reject a placeholder credential${which}`);
      rejectDummyCredential(plan, name);
    }

    step('Resolve the host credential');
    const values = resolve(bindings, false);
    step('Run a live model turn with the credential');
    notice(
      'Running bounded live model turns for the selected account. Provider charges may apply.',
    );
    acceptLiveCredential(plan, names, values);
    if (mode.kind === 'host-login') {
      step('Verify credential rotation and revocation');
      verifyRotation(plan, names, values, () => resolve(bindings, true));
    }

    step('Remove probe machines');
  } catch (error) {
    failStep();
    step('Remove probe machines', { transient: true });
    throw error;
  } finally {
    cleanedUp = removeProbeMachines(backend, names);
  }

  if (!cleanedUp) {
    throw new Error('Provider verification did not finish cleanly.');
  }
};
