import { decodeJson, isRecord } from '@agent-box/agent-api';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { WorkspaceIdentity, WorkspaceRecord } from './registry.ts';

import { assertLockLocation, LOCK } from '../lock.fixture.ts';
import { writeMarker } from './marker.ts';
import {
  ensureWorkspace,
  findWorkspace,
  listWorkspaces,
  refreshWorkspace,
  touchWorkspace,
  workspaceSlug,
} from './registry.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SAME_PREFIX = '0f8fad5b-0000-4000-8000-000000000000';

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-registry-')));
  home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const identity = (overrides: Partial<WorkspaceIdentity> = {}): WorkspaceIdentity => ({
  id: ID,
  kind: 'scratch',
  name: 'app',
  path: join(root, 'app'),
  ...overrides,
});

const entries = (): Array<string> => readdirSync(join(home, 'workspaces')).toSorted();

describe('workspaceSlug', () => {
  it('lowercases, collapses other characters into dashes, trims and limits the length', () => {
    expect(workspaceSlug('My App')).toBe('my-app');
    expect(workspaceSlug('--Agent_Box.v2--')).toBe('agent-box-v2');
    expect(workspaceSlug('日本語')).toBe('workspace');
    expect(workspaceSlug('')).toBe('workspace');
    expect(workspaceSlug('a'.repeat(39) + '-b')).toBe('a'.repeat(39));
    expect(workspaceSlug('x'.repeat(60))).toHaveLength(40);
  });
});

describe('ensureWorkspace', () => {
  it('creates a private directory named after the slug and the id under the registry lock', () => {
    const locks: Array<string> = [];
    const lock = {
      acquire: (path: string) => {
        assertLockLocation(path);
        locks.push(path);
        return 1;
      },
      release: () => undefined,
    };
    const { directory, record } = ensureWorkspace(home, lock, identity({ name: 'My App' }));
    expect(directory).toBe(join(home, 'workspaces', 'my-app-0f8fad5b'));
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, 'workspace.json')).mode & 0o777).toBe(0o600);
    const persisted = decodeJson(readFileSync(join(directory, 'workspace.json'), 'utf8'));
    expect(isRecord(persisted) ? Object.keys(persisted) : undefined).toEqual([
      'version',
      'id',
      'kind',
      'name',
      'path',
      'lastUsed',
    ]);
    expect(record).toMatchObject({ version: 1, id: ID, kind: 'scratch', name: 'My App' });
    expect(locks).toEqual([join(home, 'locks', 'workspaces.lock')]);
    expect(findWorkspace(home, ID)).toEqual({ directory, record });
  });

  it('uses 12 hex digits when another workspace has the 8-digit name', () => {
    ensureWorkspace(home, LOCK, identity({ id: SAME_PREFIX }));
    ensureWorkspace(home, LOCK, identity());
    expect(entries()).toEqual(['app-0f8fad5b', 'app-0f8fad5bd9cb']);
    expect(findWorkspace(home, ID)?.directory).toBe(join(home, 'workspaces', 'app-0f8fad5bd9cb'));
    expect(findWorkspace(home, SAME_PREFIX)?.directory).toBe(
      join(home, 'workspaces', 'app-0f8fad5b'),
    );
  });

  it('reclaims a directory left empty by a crashed creation', () => {
    mkdirSync(join(home, 'workspaces', 'app-0f8fad5b'), { recursive: true, mode: 0o700 });
    ensureWorkspace(home, LOCK, identity());
    expect(entries()).toEqual(['app-0f8fad5b']);
    expect(findWorkspace(home, ID)?.record.id).toBe(ID);
  });

  it('rejects an id registered as the other kind', () => {
    ensureWorkspace(home, LOCK, identity());
    expect(() => ensureWorkspace(home, LOCK, identity({ kind: 'git' }))).toThrow(
      'names a scratch folder',
    );
  });

  it('records use, which a refresh leaves alone', () => {
    const created = ensureWorkspace(home, LOCK, identity()).record;
    writeRecord(join(home, 'workspaces', 'app-0f8fad5b'), {
      ...created,
      lastUsed: '2020-01-01T00:00:00.000Z',
    });
    const moved = identity({ name: 'moved', path: join(root, 'moved') });
    expect(refreshWorkspace(home, LOCK, moved)?.record).toMatchObject({
      name: 'moved',
      path: join(root, 'moved'),
      lastUsed: '2020-01-01T00:00:00.000Z',
    });
    touchWorkspace(home, LOCK, ID);
    expect(findWorkspace(home, ID)?.record.lastUsed).not.toBe('2020-01-01T00:00:00.000Z');
  });
});

describe('refreshWorkspace', () => {
  it('returns undefined and writes nothing for an unregistered id', () => {
    expect(refreshWorkspace(home, LOCK, identity())).toBeUndefined();
    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps the recorded path of a folder that still carries the same marker', () => {
    const original = join(root, 'app');
    mkdirSync(original);
    writeMarker(join(original, '.abx'), ID, LOCK);
    ensureWorkspace(home, LOCK, identity());
    const copy = join(root, 'copy');
    cpSync(original, copy, { recursive: true });

    const resolved = refreshWorkspace(home, LOCK, identity({ name: 'copy', path: copy }));
    expect(resolved?.copiedFrom).toBe(original);
    expect(resolved?.record).toMatchObject({ name: 'app', path: original });

    // When the original folder's marker is gone, the copy takes over the record.
    rmSync(join(original, '.abx'), { recursive: true });
    const taken = refreshWorkspace(home, LOCK, identity({ name: 'copy', path: copy }));
    expect(taken?.copiedFrom).toBeUndefined();
    expect(findWorkspace(home, ID)?.record).toMatchObject({ name: 'copy', path: copy });
  });
});

describe('damaged registry entries', () => {
  it('lists a damaged record without failing and never lets a lookup skip it', () => {
    ensureWorkspace(home, LOCK, identity({ id: SAME_PREFIX, name: 'other' }));
    const damaged = join(home, 'workspaces', 'app-0f8fad5b');
    mkdirSync(join(damaged, 'boxes'), { recursive: true, mode: 0o700 });
    expect(listWorkspaces(home)).toEqual([
      { directory: damaged, error: expect.stringContaining('missing or invalid workspace.json') },
      expect.objectContaining({ record: expect.objectContaining({ id: SAME_PREFIX }) }),
    ]);
    expect(() => findWorkspace(home, ID)).toThrow('missing or invalid workspace.json');
    expect(() => ensureWorkspace(home, LOCK, identity())).toThrow('It was preserved');
    expect(entries()).toEqual(['app-0f8fad5b', 'other-0f8fad5b']);

    writeFileSync(join(damaged, 'workspace.json'), '{}', { mode: 0o600 });
    rmSync(join(damaged, 'boxes'), { recursive: true });
    expect(() => findWorkspace(home, ID)).toThrow('missing or invalid workspace.json');
  });

  it('refuses an id held by two records', () => {
    const first = ensureWorkspace(home, LOCK, identity()).directory;
    const duplicate = join(home, 'workspaces', 'copy-0f8fad5b');
    cpSync(first, duplicate, { recursive: true });
    chmodSync(duplicate, 0o700);
    chmodSync(join(duplicate, 'workspace.json'), 0o600);
    expect(() => findWorkspace(home, ID)).toThrow('More than one workspace directory');
  });
});

const writeRecord = (directory: string, record: WorkspaceRecord): void => {
  writeFileSync(join(directory, 'workspace.json'), JSON.stringify(record), { mode: 0o600 });
};
