import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';

import type { WorkspaceKind } from './identity.ts';

import { LOCK } from '../lock.fixture.ts';
import { markerDirectory, writeMarker } from './marker.ts';
import { ensureWorkspace } from './registry.ts';

/**
 * Gives a folder a workspace marker and registers it in a test home, creating the folder if it is
 * missing. A Git folder without a `.git` directory gets its marker in `abx/`, as a common Git
 * directory would. A folder that already has a marker keeps its id. Returns the workspace id.
 */
export const registerWorkspace = (
  home: string,
  directory: string,
  kind: WorkspaceKind = 'scratch',
  id: string = randomUUID(),
): string => {
  mkdirSync(directory, { recursive: true });
  const path = realpathSync(directory);
  const marked = writeMarker(markerDirectory(kind, path), id, LOCK);
  ensureWorkspace(home, LOCK, { id: marked, kind, name: basename(path), path });
  return marked;
};
