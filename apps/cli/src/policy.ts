import type { ExpectedMachine } from '@agent-box/network';
import type { MachineStatus, Smolvm } from '@agent-box/smolvm';

import { verifyNetwork } from '@agent-box/network';

import { CliError, isCliError } from './output/cli-error.ts';

/**
 * Confirms the live machine matches the recorded network and mount policy, as `verifyNetwork` does,
 * and reports any mismatch as `policy-mismatch`. A failure that already carries a code, such as a
 * smolvm failure, keeps it.
 */
export const verifyPolicy = (
  backend: Pick<Smolvm, 'networkEvidence'>,
  status: MachineStatus,
  expected: ExpectedMachine,
): void => {
  try {
    verifyNetwork(backend, status, expected);
  } catch (error) {
    if (isCliError(error) || !(error instanceof Error)) {
      throw error;
    }

    throw new CliError('policy-mismatch', error.message);
  }
};
