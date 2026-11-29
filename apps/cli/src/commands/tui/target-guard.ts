import { escapeOutput } from '@agent-box/smolvm';

import type { ExpectedTarget } from './tui.types.ts';

import { assertExpectedWorkspace } from '../../boxes/expected-workspace.ts';
import { resolveWorkspace } from '../../boxes/host.ts';
import { readBox } from '../../boxes/state.ts';

/**
 * Re-verifies that the target folder still resolves to the exact expected workspace identity and,
 * when creating a new box, does not already contain a box with the requested name.
 */
export function verifyWorkspaceTarget(home: string, target: ExpectedTarget): void {
  const resolved = resolveWorkspace({
    scratch: target.workspaceKind === 'scratch',
    cwd: target.checkoutPath,
    home,
  });
  const markerId = assertExpectedWorkspace(resolved, target);
  if (target.createBoxName !== undefined && markerId !== undefined) {
    const existing = readBox(home, markerId, target.createBoxName);
    if (existing !== undefined) {
      throw new Error(
        `Box ${escapeOutput(target.createBoxName)} already exists in ` +
          `${escapeOutput(target.workspacePath)}; refusing to reopen an existing box during create.`,
      );
    }
  }
}
