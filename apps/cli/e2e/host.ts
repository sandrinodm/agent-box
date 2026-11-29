import { detectHostTarget } from '@agent-box/host-platform';
import { userInfo } from 'node:os';
import { join } from 'node:path';

/**
 * Host identity for the compiled binary and its native guest image.
 */
export const TARGET = detectHostTarget();

/**
 * Linux fixtures must use the account's approved pinned engine installation.
 */
export const SMOLVM = process.env.ABX_SMOLVM ?? join(userInfo().homedir, '.local/bin/smolvm');
