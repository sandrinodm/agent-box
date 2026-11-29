import type { MergeJsonPayload } from '@agent-box/guest';

import { guestCommand } from '@agent-box/guest';

/**
 * Wall-clock timeout passed to the guest `merge-json` command before agent launch.
 */
const SETUP_TIMEOUT = '5s';

/**
 * Builds a bounded, non-root guest command that atomically merges adapter-owned config fields.
 * Paths are trusted home-relative components. Existing config must be an owned JSON object. Private
 * directories reject existing group or world access. Missing required env exits silently.
 */
export const guestJsonSetup = (options: MergeJsonPayload): Array<string> => {
  return guestCommand('merge-json', options, { timeout: SETUP_TIMEOUT });
};
