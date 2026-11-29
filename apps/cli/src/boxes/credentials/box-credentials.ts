import type { CredentialAdmission, CredentialBinding } from '@agent-box/auth';

import { selectCredentialBindings } from '@agent-box/auth';
import { assertBindings } from '@agent-box/network';

import type { ReceiptHost } from '../../auth/verification/receipt.ts';
import type { Box } from '../state.ts';

import { selectAgents } from '../../agents.ts';
import { hasAuthEvidence } from '../../auth/verification/provider.ts';

/**
 * Reconstructs authority from the immutable box selection before releasing any secret.
 */
export const verifiedBoxBindings = (ctx: ReceiptHost, box: Box): Array<CredentialBinding> => {
  if (box.revoking) {
    throw new Error('Cannot resolve credentials during a pending revocation.');
  }

  const primary = box.agents[0];
  if (primary === undefined) {
    throw new Error('Credential-bound box state is missing an agent.');
  }

  const agents = selectAgents(primary, box.agents);
  // Authority comes only from the selections recorded at creation, never from the user config.
  const bindings = selectCredentialBindings(
    agents,
    box.network.mode,
    box.auth ?? [],
    authVerified(ctx, box.template),
  );
  const publicBindings = bindings.map(({ name, env, host }) => ({ name, env, host }));
  assertBindings(publicBindings, box.bindings);
  return bindings;
};

/**
 * Checks for verification evidence matching the given agent, auth mode and template.
 */
export const authVerified =
  (host: ReceiptHost, template: string): CredentialAdmission =>
  (agent, mode) =>
    hasAuthEvidence(host, template, agent, mode);
