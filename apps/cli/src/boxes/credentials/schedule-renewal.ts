import { currentAccount } from '@agent-box/host-platform';
import { homedir } from 'node:os';

import type { Host } from '../host.ts';
import type { Box } from '../state.ts';

import { recordDiagnostic } from '../../output/diagnostics.ts';
import { renewableSelection } from './renewal-status.ts';

/**
 * Starts a detached worker only for a box with renewable login authority.
 */
export const scheduleRenewal = (
  host: Pick<Host, 'home' | 'spawnWorker' | 'target'>,
  box: Box,
): void => {
  if (!box.auth?.some((entry) => renewableSelection(entry, host))) {
    return;
  }

  const args = ['abx', '_renew-box', box.workspaceId, box.name, box.id];
  const accountHome = host.target?.os === 'linux' ? currentAccount().homedir : homedir();
  const env = [
    'HOME=' + accountHome,
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
    'ABX_HOME=' + host.home,
  ];
  for (const key of ['ABX_SMOLVM', 'ABX_SMOLVM_STATE_DIR']) {
    if (process.env[key]) {
      env.push(key + '=' + process.env[key]);
    }
  }

  recordDiagnostic({ event: 'renewal-worker', boxId: box.id, state: 'requested' });
  if (!host.spawnWorker || host.spawnWorker(args.join('\0') + '\0', env.join('\0') + '\0') !== 0) {
    recordDiagnostic({ event: 'renewal-worker', boxId: box.id, state: 'spawn-failed' });
    throw new Error('The host credential renewal worker could not start.');
  }
};
