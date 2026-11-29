import type { MachineMount } from '@agent-box/smolvm';
import type { FakeStatus } from '@agent-box/smolvm/testing';

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { WorkspaceKind } from '../workspaces/identity.ts';
import type { Box, PlannedBox } from './state.ts';

import { hexPrefix } from '../workspaces/identity.ts';
import { findWorkspace } from '../workspaces/registry.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { writeBox } from './state.ts';
import { boxMounts, createTranscriptStore } from './transcripts.ts';

/**
 * Stores a planned box in a test home the way creation does: its directory and `transcripts/`, then
 * `box.json`. Registers the box's workspace first when the home does not know it. Returns the
 * stored box, whose id may differ from the planned one only on a directory name clash.
 */
export const storeBox = (home: string, planned: PlannedBox): Box => {
  ensureTestWorkspace(home, planned.workspaceId, planned.base === null ? 'scratch' : 'git');
  const box = createTranscriptStore(home, planned);
  writeBox(home, box);
  return box;
};

/**
 * Registers a workspace id in a test home when it is not registered yet, using the folder
 * `<home>/workspace-<first 8 hex of the id>`. Returns the workspace directory below the home.
 */
export const ensureTestWorkspace = (
  home: string,
  workspaceId: string,
  kind: WorkspaceKind = 'git',
): string => {
  const found = findWorkspace(home, workspaceId);
  if (found) {
    return found.directory;
  }

  registerWorkspace(home, join(home, `workspace-${hexPrefix(workspaceId, 8)}`), kind, workspaceId);
  return findWorkspace(home, workspaceId)?.directory ?? '';
};

/**
 * Writes raw `box.json` content for a box name into a new box directory of a test workspace, for
 * tests of damaged or tampered records. Returns the box directory.
 */
export const writeRawBox = (
  home: string,
  box: { workspaceId: string; name: string; id?: string },
  content: string,
): string => {
  const id = box.id ?? randomUUID();
  const directory = join(
    ensureTestWorkspace(home, box.workspaceId),
    'boxes',
    `${box.name}-${hexPrefix(id, 8)}`,
  );
  mkdirSync(join(directory, 'transcripts'), { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, 'box.json'), content, { mode: 0o600 });
  return directory;
};

/**
 * The transcript share a fake machine of the box reports, matching what creation configured.
 */
export const mountedStatus = (box: Box): Pick<FakeStatus, 'mounts' | 'sharedFolders'> => {
  const mounts = boxMounts(box);
  return {
    mounts: mounts.length,
    sharedFolders: mounts.map(({ host, guest }) => ({ host, guest, mode: 'rw' })),
  };
};

/**
 * The mounts a fake machine reports through its shared folders, for building its network evidence.
 */
export const sharedMounts = (status: Pick<FakeStatus, 'sharedFolders'>): Array<MachineMount> =>
  status.sharedFolders.map(({ host, guest }) => ({ host, guest }));
