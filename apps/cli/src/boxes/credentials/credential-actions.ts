import type { AgentCredential, AgentName } from '@agent-box/agent-api';
import type { AgentSelection, CredentialBinding } from '@agent-box/auth';
import type { Vm } from '@agent-box/smolvm';

import { bindsCredential, isHostGrantRejected } from '@agent-box/agent-api';
import { resolveCredentialEnvironment } from '@agent-box/auth';

import type { Host } from '../host.ts';
import type { Box, BoxCredentialState } from '../state.ts';

import { storedAuthMode } from '../../agents.ts';
import {
  refreshesOnDemand,
  resolveHostProfile,
  withCurrentHostToken,
} from '../../auth/host-login/profiles.ts';
import { withTemplateAuthLock } from '../../auth/verification/template-lock.ts';
import { CliError } from '../../output/cli-error.ts';
import { verifyPolicy } from '../../policy.ts';
import { assertBoxIdentity, inspectBox, machineName } from '../machine.ts';
import { withCredentialState, writeBox } from '../state.ts';
import { boxMounts } from '../transcripts.ts';
import { verifiedBoxBindings } from './box-credentials.ts';
import { recordPassStore, recordRenewal } from './renewal-status.ts';

/**
 * Refreshes the selected, already-bound credentials after rechecking the live machine policy.
 */
export const refreshBoxCredentials = (host: Host, box: Box, agent?: AgentName): void => {
  withTemplateAuthLock(host.lock, host.home, box.template, () => {
    if (inspectBox(host.backend, box).status.state !== 'running') {
      throw new Error('Refresh requires a running box.');
    }

    const bindings = verifiedBoxBindings(host, box).filter((binding) =>
      agent ? binding.agent === agent : binding.reference.kind === 'host-login',
    );
    if (!bindings.length) {
      throw new Error('No matching credential to refresh.');
    }

    const refreshCredential = credentialUpdater(host, box);
    for (const binding of bindings) {
      try {
        const refresh = agent !== undefined && rotatesOnRequest(binding.reference);
        let expiresAt = 0;
        const env = resolveCredentialEnvironment([binding], {
          resolveHostToken: (reference) => {
            const grant = resolveHostProfile({ ...host, ...reference, refresh });
            expiresAt = grant.expiresAt;
            return grant.token;
          },
        });
        inspectBox(host.backend, box);

        /**
         * Writes pass-store metadata, pushes the resolved env to the VM, and records renewal state.
         */
        const deliver = (): void => {
          if (binding.reference.kind === 'pass') {
            recordPassStore(host, box, binding.agent);
          }

          refreshCredential(binding.name, env);
          if (binding.reference.kind === 'host-login') {
            recordRenewal(host, box, binding.agent, { state: 'delivered', expiresAt });
          }
        };
        const reference = binding.reference;
        if (reference.kind === 'host-login') {
          const token = env[binding.env];
          if (!token || !withCurrentHostToken({ ...host, ...reference }, token, deliver)) {
            throw new Error('The native host client changed the access token. Retry refresh.');
          }
        } else {
          deliver();
        }
      } catch (error) {
        if (isHostGrantRejected(error)) {
          revokeBoxCredential(host, box, binding.agent);
        }

        throw error;
      }
    }
  });
};

/**
 * Removes just this box's binding, including after an interrupted state-file write.
 */
export const revokeBoxCredential = (host: Host, box: Box, agent: AgentName): void => {
  if (box.revoking && box.revoking !== agent) {
    throw new Error('Finish the pending credential revocation first.');
  }

  const entry = box.auth?.find((selection) => selection.agent === agent);
  const credential = entry && boundCredential(entry);
  if (!credential || !box.bindings.some((binding) => binding.name === credential.name)) {
    throw new Error('This box has no recorded host binding for that agent.');
  }

  const name = machineName(box);
  const status = host.backend.status(name);
  if (!status) {
    throw new CliError('machine-missing', 'Cannot revoke credentials for a missing machine.');
  }

  assertBoxIdentity(box, status);
  const remaining = box.bindings.filter((binding) => binding.name !== credential.name);
  const vm = host.backend.machine(name);
  if (status.credentials.some((binding) => binding.name === credential.name)) {
    verifyPolicy(host.backend, status, {
      policy: box.network,
      bindings: box.bindings,
      mounts: boxMounts(box),
    });
    writeBox(host.home, withCredentialState(box, { ...credentialState(box), revoking: agent }));
    try {
      vm.removeCredential(credential.name);
      inspectBox(host.backend, { ...box, bindings: remaining });
    } catch {
      const actual = host.backend.status(name);
      if (actual) {
        assertBoxIdentity(box, actual);
        if (actual.state === 'running') {
          vm.stop();
        }
      }

      throw new Error(
        'Revocation could not be confirmed. Retry revocation before restarting this box.',
      );
    }
  } else {
    verifyPolicy(host.backend, status, {
      policy: box.network,
      bindings: remaining,
      mounts: boxMounts(box),
    });
  }

  const auth = box.auth?.filter((selection) => selection.agent !== agent) ?? [];
  writeBox(host.home, withCredentialState(box, { bindings: remaining, auth, revoking: undefined }));
};

/**
 * Lists the agents whose credential is bound to a box, in selection order.
 */
export const boundAgents = (box: Box): Array<AgentName> =>
  (box.auth ?? []).flatMap((entry) => {
    const credential = boundCredential(entry);
    return credential && box.bindings.some((binding) => binding.name === credential.name)
      ? [entry.agent]
      : [];
  });

/**
 * Returns whether an explicit refresh for `reference` should request a fresh token rotation.
 */
const rotatesOnRequest = (reference: CredentialBinding['reference']): boolean =>
  reference.kind !== 'host-login' || refreshesOnDemand(reference.client);

/**
 * Extracts the mutable credential fields persisted in box state.
 */
const credentialState = (box: Box): BoxCredentialState => ({
  bindings: box.bindings,
  auth: box.auth,
  revoking: box.revoking,
});

/**
 * Returns the host-bound credential metadata for an auth selection, or `undefined` if unbound.
 */
const boundCredential = (entry: AgentSelection): AgentCredential | undefined => {
  const mode = storedAuthMode(entry);
  return bindsCredential(mode) ? mode.credential : undefined;
};

/**
 * Returns the credential refresh operation for this immutable machine.
 */
export const credentialUpdater = (host: Host, box: Box): Vm['refreshCredential'] =>
  host.backend.machine(machineName(box)).refreshCredential;
