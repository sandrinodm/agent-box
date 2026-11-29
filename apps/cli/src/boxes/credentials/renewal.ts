import type { AgentName } from '@agent-box/agent-api';
import type { CredentialBinding, LoginReference, ProviderRuntime } from '@agent-box/auth';

import { isHostGrantRejected } from '@agent-box/agent-api';
import { resolveCredentialEnvironment } from '@agent-box/auth';
import { systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';

import type { Host } from '../host.ts';
import type { Box } from '../state.ts';

import {
  isHostAuthorityExpired,
  resolveHostProfile,
  withCurrentHostToken,
} from '../../auth/host-login/profiles.ts';
import { withTemplateAuthLock } from '../../auth/verification/template-lock.ts';
import { isCliError } from '../../output/cli-error.ts';
import { recordDiagnostic } from '../../output/diagnostics.ts';
import { classify } from '../../output/errors.ts';
import { verifyPolicy } from '../../policy.ts';
import { inspectBox, machineName, reconcileBox } from '../machine.ts';
import { isBoxId, isWorkspaceId, readBox, withBoxLock } from '../state.ts';
import { boxMounts } from '../transcripts.ts';
import { verifiedBoxBindings } from './box-credentials.ts';
import { credentialUpdater, revokeBoxCredential } from './credential-actions.ts';
import {
  recordRenewal,
  recordWorker,
  renewableSelection,
  renewalLock,
  usesAccountStore,
} from './renewal-status.ts';

/**
 * Sleep interval in seconds between credential checks.
 */
const POLL_SECONDS = '60';

/**
 * Immutable machine and workspace identity supplied by the launcher.
 */
type RenewalTarget = Pick<Box, 'workspaceId' | 'name' | 'id'>;

/**
 * Current native access token and its Unix expiry in milliseconds.
 */
type Grant = {
  /**
   * Bearer token read from the native host login profile.
   */
  token: string;

  /**
   * Token expiration timestamp in Unix milliseconds.
   */
  expiresAt: number;
};

/**
 * Outcome of the out-of-lock lookup. Pass reads its selected store during verified delivery.
 */
type RenewalResult =
  | { kind: 'resolved'; grant: Grant }
  | { kind: 'pass' | 'rejected' | 'provider-unavailable' | 'authority-expired' };

/**
 * Host authority operations used by one renewal poll.
 */
type RenewalRuntime = {
  /**
   * Optional provider runtime override used when resolving pass-store credentials in tests.
   */
  provider?: ProviderRuntime;

  /**
   * Reads the current unexpired bearer grant for a host-login profile outside the box lock.
   */
  resolve: (profile: LoginReference) => Grant;

  /**
   * Verifies `token` is still current under the profile lock before running `deliver`; returns
   * false on mismatch.
   */
  withCurrentToken: (profile: LoginReference, token: string, deliver: () => void) => boolean;
};

/**
 * Carries the verified starting selection across an unlocked native lookup.
 */
type RenewalAttempt = {
  /**
   * Reconciled box state captured before releasing the box lock for the lookup.
   */
  box: Box;

  /**
   * Specific credential binding being renewed in this iteration.
   */
  binding: CredentialBinding;

  /**
   * Result of the unlocked host-login lookup or pass-store marker.
   */
  lookup: RenewalResult;
};

/**
 * A kernel-held per-machine lock makes repeated launches and terminal reattachments idempotent.
 */
export const runRenewalWorker = (
  host: Host,
  workspaceId: string,
  name: string,
  id: string,
): void => {
  if (!isBoxId(id) || !isWorkspaceId(workspaceId)) {
    throw new Error('Invalid renewal target.');
  }

  const saved = readBox(host.home, workspaceId, name);
  if (!saved || saved.id !== id) {
    recordDiagnostic({ event: 'renewal-worker', boxId: id, state: 'target-gone' });
    return;
  }

  const target = { workspaceId, name, id };
  process.chdir('/');
  const descriptor = host.lock.acquire(renewalLock(host.home, target));
  if (descriptor < 0) {
    recordDiagnostic({ event: 'renewal-worker', boxId: id, state: 'lock-unavailable' });
    return;
  }

  try {
    recordWorker(host, saved, descriptor);
    recordDiagnostic({ event: 'renewal-worker', boxId: id, state: 'watching' });
    for (;;) {
      const slept = spawnSync(systemToolPath('/bin/sleep'), [POLL_SECONDS], {
        cwd: '/',
        env: {},
        stdio: 'ignore',
      });
      if (slept.status !== 0) {
        recordDiagnostic({ event: 'renewal-worker', boxId: id, state: 'sleep-interrupted' });
        return;
      }

      if (!tryRenewal(host, target)) {
        recordDiagnostic({ event: 'renewal-worker', boxId: id, state: 'inactive' });
        return;
      }
    }
  } finally {
    host.lock.release(descriptor);
  }
};

/**
 * Resolves grants outside the box and template locks and rechecks authority before delivery.
 * Returns false once the target is absent, stopped, or has no renewable binding.
 */
export const renewBoxOnce = (
  host: Host,
  target: RenewalTarget,
  runtime: RenewalRuntime = nativeRenewalRuntime(host),
): boolean => {
  const snapshot = withActiveBox(host, target, (box) => ({
    box,
    bindings: renewableBindings(host, box),
  }));
  if (!snapshot || snapshot.bindings.length === 0) {
    return false;
  }

  for (const binding of snapshot.bindings) {
    const lookup =
      binding.reference.kind === 'host-login'
        ? resolveRenewal(runtime, binding.reference, host.target?.os === 'linux')
        : { kind: 'pass' as const };
    if (!lookup) {
      continue;
    }

    const active = withActiveBox(host, target, (box) =>
      deliverRenewal(host, box, { box: snapshot.box, binding, lookup }, runtime),
    );
    if (active !== true) {
      return false;
    }
  }

  return true;
};

/**
 * Runs one renewal tick and swallows transient errors so the worker retries on the next interval.
 */
const tryRenewal = (host: Host, target: RenewalTarget): boolean => {
  try {
    return renewBoxOnce(host, target);
  } catch (error) {
    // Contention and temporary backend failures are retried on the next tick.
    recordDiagnostic({ event: 'renewal-retry', code: classify(error).code }, error);
    return true;
  }
};

/**
 * Acquires the box and template locks, verifies the VM is running and matches policy, then runs
 * `action`. Returns `undefined` when the box is gone, stopped, unready, or has no renewable
 * selections.
 */
const withActiveBox = <T>(
  host: Host,
  target: RenewalTarget,
  action: (box: Box) => T,
): T | undefined =>
  withBoxLock(host.lock, host.home, target, () => {
    const box = readBox(host.home, target.workspaceId, target.name);
    if (
      !box ||
      box.id !== target.id ||
      !box.auth?.some((entry) => renewableSelection(entry, host))
    ) {
      return undefined;
    }

    const status = host.backend.status(machineName(box));
    if (status?.state !== 'running') {
      return undefined;
    }

    let result: T | undefined;
    withTemplateAuthLock(host.lock, host.home, box.template, () => {
      const verified = reconcileBox(box, status);
      if (!verified.ready) {
        return;
      }

      verifyPolicy(host.backend, status, {
        policy: verified.network,
        bindings: verified.bindings,
        mounts: boxMounts(verified),
      });
      result = action(verified);
    });
    return result;
  });

/**
 * Filters a box's verified bindings to those eligible for background renewal on this host OS.
 */
const renewableBindings = (host: Host, box: Box): Array<CredentialBinding> =>
  verifiedBoxBindings(host, box).filter(
    ({ reference }) =>
      reference.kind === 'host-login' || (host.target?.os === 'linux' && reference.kind === 'pass'),
  );

/**
 * Constructs the default host-login renewal runtime backed by the local profile store.
 */
const nativeRenewalRuntime = (host: Host): RenewalRuntime => ({
  resolve: (profile) => resolveHostProfile({ ...host, ...profile }),
  withCurrentToken: (profile, token, deliver) =>
    withCurrentHostToken({ ...host, ...profile }, token, deliver),
});

/**
 * Classifies a native lookup without recording provider output.
 */
const resolveRenewal = (
  runtime: RenewalRuntime,
  reference: LoginReference,
  linux: boolean,
): RenewalResult | undefined => {
  try {
    return { kind: 'resolved', grant: runtime.resolve(reference) };
  } catch (error) {
    if (isHostGrantRejected(error)) {
      return { kind: 'rejected' };
    }

    recordDiagnostic({ event: 'renewal-retry', code: classify(error).code }, error);
    if (!linux || (isCliError(error) && error.code === 'lock-busy')) {
      return undefined;
    }

    return { kind: isHostAuthorityExpired(error) ? 'authority-expired' : 'provider-unavailable' };
  }
};

/**
 * Revalidates the box and its individual binding before applying a lookup result.
 */
const deliverRenewal = (
  host: Host,
  box: Box,
  attempt: RenewalAttempt,
  runtime: RenewalRuntime,
): boolean => {
  const { box: snapshot, binding, lookup } = attempt;
  if (!sameBoxPolicy(snapshot, box)) {
    return false;
  }

  const bindings = renewableBindings(host, box);
  if (!sameBinding(snapshot, box, bindings, binding)) {
    return bindings.length > 0;
  }

  if (lookup.kind === 'provider-unavailable' || lookup.kind === 'authority-expired') {
    return suspendRenewal(host, box, binding.agent, lookup.kind);
  }

  if (binding.reference.kind === 'pass') {
    return renewPassCredential(host, box, binding, runtime);
  }

  const outcome = deliverHostLogin(host, box, attempt, runtime);
  if (outcome !== undefined) {
    return outcome;
  }

  revokeBoxCredential(host, box, binding.agent);
  return bindings.length > 1;
};

/**
 * Pushes a resolved host-login grant under the profile token check. Returns whether the renewal
 * loop should continue, or `undefined` when the grant was rejected and must be revoked.
 */
const deliverHostLogin = (
  host: Host,
  box: Box,
  { binding, lookup }: RenewalAttempt,
  runtime: RenewalRuntime,
): boolean | undefined => {
  if (lookup.kind !== 'resolved' || binding.reference.kind !== 'host-login') {
    return undefined;
  }

  const { token, expiresAt } = lookup.grant;
  if (expiresAt <= Date.now()) {
    return suspendRenewal(host, box, binding.agent, 'authority-expired');
  }

  const refresh = credentialUpdater(host, box);
  const state = { delivering: false };
  try {
    const delivered = runtime.withCurrentToken(binding.reference, token, () => {
      state.delivering = true;
      recordRenewal(host, box, binding.agent, { state: 'delivery-unconfirmed' });
      refresh(binding.name, { [binding.env]: token });
      recordRenewal(host, box, binding.agent, { state: 'delivered', expiresAt });
    });
    if (!delivered) {
      recordRenewal(host, box, binding.agent, { state: 'delivery-unconfirmed' });
    }

    return true;
  } catch (error) {
    if (state.delivering || (isCliError(error) && error.code === 'lock-busy')) {
      throw error;
    }

    if (!isHostGrantRejected(error)) {
      if (host.target?.os !== 'linux') {
        throw error;
      }

      return suspendRenewal(host, box, binding.agent, 'provider-unavailable');
    }

    return undefined;
  }
};

/**
 * Reads the pinned account store and rechecks live machine policy after the provider returns.
 */
function renewPassCredential(
  host: Host,
  box: Box,
  binding: CredentialBinding,
  runtime: RenewalRuntime,
): boolean {
  if (!usesAccountStore(host, box, binding.agent)) {
    return true;
  }

  let env: Record<string, string>;
  try {
    env = resolveCredentialEnvironment([binding], { runtime: runtime.provider });
  } catch {
    return suspendRenewal(host, box, binding.agent, 'provider-unavailable');
  }

  recordRenewal(host, box, binding.agent, { state: 'delivery-unconfirmed' });
  inspectBox(host.backend, box);
  credentialUpdater(host, box)(binding.name, env);
  recordRenewal(host, box, binding.agent, { state: 'delivered' });
  return true;
}

/**
 * Stops a verified Linux machine on loss of authority, preserving its binding for restart.
 */
const suspendRenewal = (
  host: Host,
  box: Box,
  agent: AgentName,
  reason: 'provider-unavailable' | 'authority-expired',
): boolean => {
  if (host.target?.os !== 'linux') {
    return true;
  }

  try {
    recordRenewal(host, box, agent, { state: reason });
  } finally {
    host.backend.machine(machineName(box)).stop();
  }

  return false;
};

/**
 * Checks that base image, template, and network egress policy did not change across an unlocked
 * lookup.
 */
const sameBoxPolicy = (before: Box, after: Box): boolean =>
  before.base === after.base &&
  before.template === after.template &&
  before.network.mode === after.network.mode &&
  before.network.hosts.length === after.network.hosts.length &&
  before.network.hosts.every((host, index) => host === after.network.hosts[index]);

/**
 * Checks that the target agent's auth selection and binding identity match the pre-lookup snapshot.
 */
const sameBinding = (
  before: Box,
  after: Box,
  bindings: Array<CredentialBinding>,
  binding: CredentialBinding,
): boolean => {
  const earlier = before.auth?.find((entry) => entry.agent === binding.agent);
  const current = after.auth?.find((entry) => entry.agent === binding.agent);
  if (
    !earlier ||
    !current ||
    current.from !== earlier.from ||
    current.provider !== earlier.provider ||
    current.mode !== earlier.mode
  ) {
    return false;
  }

  return bindings.some(
    (c) =>
      c.agent === binding.agent &&
      c.name === binding.name &&
      c.env === binding.env &&
      c.host === binding.host,
  );
};
