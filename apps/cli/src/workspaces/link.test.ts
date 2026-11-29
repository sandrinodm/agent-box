import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { Workspace } from '../boxes/host.ts';
import type { Lock } from '../lock.ts';
import type { WorkspaceKind } from './identity.ts';

import { runGit } from '../boxes/git.fixture.ts';
import { resolveWorkspace } from '../boxes/host.ts';
import { storeBox } from '../boxes/state.fixture.ts';
import { findBoxDirectory, listBoxes } from '../boxes/state.ts';
import { makeBox } from '../boxes/stop.fixture.ts';
import { assertLockLocation, LOCK } from '../lock.fixture.ts';
import { findLinkTarget, folderStatus, linkWorkspace, newWorkspace, shortId } from './link.ts';
import { markerDirectory, readMarker, writeMarker } from './marker.ts';
import { findWorkspace } from './registry.ts';
import { registerWorkspace } from './workspaces.fixture.ts';

const MARKER_LOCK = /\/\.?abx\/workspace\.lock$/u;
const REGISTRY_LOCK = /\/locks\/workspaces\.lock$/u;
const SHA256_BASE = 'a'.repeat(64);

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-link-')));
  home = join(root, 'abx-home');
  mkdirSync(home, { mode: 0o700 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Records workspace locks and rejects the reverse lock order. `onAcquire` runs before a lock is
 * granted, so tests can inject an error or interleave a competing operation.
 */
const recordingLock = (onAcquire?: (path: string) => void): Lock & { taken: Array<string> } => {
  const held = new Map<number, string>();
  const taken: Array<string> = [];
  let next = 1;
  return {
    taken,
    acquire: (path) => {
      assertLockLocation(path);
      const active = [...held.values()];
      if (active.includes(path)) {
        return -1;
      }

      if (MARKER_LOCK.test(path) && active.some((other) => REGISTRY_LOCK.test(other))) {
        throw new Error(`Reverse workspace lock order: ${path}`);
      }

      onAcquire?.(path);
      const handle = next++;
      held.set(handle, path);
      taken.push(path);
      return handle;
    },
    release: (handle) => {
      held.delete(handle);
    },
  };
};

/**
 * Creates a Git repository with one commit in a new folder below the test root.
 */
const createRepo = (name: string): string => {
  const path = join(root, name);
  runGit(root, ['init', '-q', '--initial-branch=main', path]);
  writeFileSync(join(path, 'file.txt'), `${name}\n`);
  runGit(path, ['add', '--all']);
  runGit(path, ['commit', '-qm', name]);
  return path;
};

const folder = (name: string): string => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};

const resolveIn = (cwd: string, kind: WorkspaceKind = 'git'): Workspace =>
  resolveWorkspace({ cwd, home, userHome: root, scratch: kind === 'scratch' });

/**
 * Registers a folder's workspace and stores one live box in it, from the repository's HEAD for Git.
 */
const withBox = (path: string, kind: WorkspaceKind, name = 'task') => {
  const id = registerWorkspace(home, path, kind);
  const base = kind === 'git' ? runGit(path, ['rev-parse', 'HEAD']) : null;
  const box = storeBox(home, { ...makeBox(name), workspaceId: id, base, workspacePath: path });
  return { id, box };
};

const target = (id: string) => findWorkspace(home, id) ?? expect.unreachable();

describe('findLinkTarget', () => {
  it('matches the full id, short id, directory name, recorded path and name, in that order', () => {
    const id = registerWorkspace(home, folder('app'), 'scratch');
    const { directory } = target(id);
    for (const word of [id, shortId(id), directory.split('/').at(-1) ?? '', join(root, 'app')]) {
      expect(findLinkTarget(home, word).record.id).toBe(id);
    }

    expect(findLinkTarget(home, 'app').record.id).toBe(id);
  });

  it('matches a recorded folder that no longer exists through its canonical parent', () => {
    const id = registerWorkspace(home, folder('gone'), 'scratch');
    rmSync(join(root, 'gone'), { recursive: true });
    expect(findLinkTarget(home, join(root, 'gone')).record.id).toBe(id);
  });

  it('lists the candidates of an ambiguous name and rejects an unknown one', () => {
    const first = registerWorkspace(home, folder('one/app'), 'scratch');
    const second = registerWorkspace(home, folder('two/app'), 'scratch');
    const attempt = () => findLinkTarget(home, 'app');
    expect(attempt).toThrow('app matches more than one workspace');
    expect(attempt).toThrow(shortId(first));
    expect(attempt).toThrow(shortId(second));
    expect(() => findLinkTarget(home, 'nothing')).toThrow('No workspace matches nothing.');
  });
});

describe('linkWorkspace', () => {
  it('brings back the boxes of a moved Git repository whose marker was lost', () => {
    const original = createRepo('app');
    const { id, box } = withBox(original, 'git');
    const boxDirectory = findBoxDirectory(home, id, box.name);
    const moved = join(root, 'moved');
    renameSync(original, moved);
    rmSync(join(moved, '.git', 'abx'), { recursive: true });
    const lock = recordingLock();
    const linked = linkWorkspace(home, lock, {
      workspace: resolveIn(moved),
      target: findLinkTarget(home, 'app'),
      force: false,
    });
    expect(linked.record).toMatchObject({ id, path: moved, name: 'moved' });
    expect(linked.previous).toBeUndefined();
    expect(readMarker(join(moved, '.git', 'abx'))).toBe(id);
    expect(target(id).record.path).toBe(moved);
    expect(listBoxes(home, id).map(({ name }) => name)).toEqual(['task']);
    expect(findBoxDirectory(home, id, box.name)).toBe(boxDirectory);
    expect(lock.taken.some((path) => MARKER_LOCK.test(path))).toBe(true);
    expect(lock.taken.some((path) => REGISTRY_LOCK.test(path))).toBe(true);
  });

  it('refuses a workspace of the other kind', () => {
    const { id } = withBox(createRepo('app'), 'git');
    const scratch = folder('notes');
    expect(() =>
      linkWorkspace(home, LOCK, {
        workspace: resolveIn(scratch, 'scratch'),
        target: target(id),
        force: true,
      }),
    ).toThrow('is a scratch folder, but workspace');
    expect(readMarker(join(scratch, '.abx'))).toBeUndefined();
  });

  it('refuses when this folder already belongs to a workspace with live boxes', () => {
    const { id } = withBox(folder('old'), 'scratch');
    rmSync(join(root, 'old'), { recursive: true });
    const here = folder('here');
    const { id: current } = withBox(here, 'scratch', 'mine');
    const attempt = () =>
      linkWorkspace(home, LOCK, {
        workspace: resolveIn(here, 'scratch'),
        target: target(id),
        force: true,
      });
    expect(attempt).toThrow(
      `already belongs to workspace ${shortId(current)}, which has 1 live box`,
    );
    expect(readMarker(join(here, '.abx'))).toBe(current);
  });

  it('refuses a Git workspace whose box base this repository does not have', () => {
    const { id } = withBox(createRepo('app'), 'git');
    rmSync(join(root, 'app'), { recursive: true });
    const unrelated = createRepo('unrelated');
    expect(() =>
      linkWorkspace(home, LOCK, {
        workspace: resolveIn(unrelated),
        target: target(id),
        force: true,
      }),
    ).toThrow('which ' + unrelated + ' does not have');
    expect(readMarker(join(unrelated, '.git', 'abx'))).toBeUndefined();
  });

  it('refuses a box base of another object format', () => {
    const original = createRepo('app');
    const id = registerWorkspace(home, original, 'git');
    storeBox(home, { ...makeBox('wide'), workspaceId: id, base: SHA256_BASE });
    rmSync(original, { recursive: true });
    const other = createRepo('other');
    expect(() =>
      linkWorkspace(home, LOCK, { workspace: resolveIn(other), target: target(id), force: true }),
    ).toThrow('another object format than this sha1 repository');
  });

  it('refuses a copy while the recorded folder keeps the marker, and moves it with --force', () => {
    const original = createRepo('app');
    const { id } = withBox(original, 'git');
    const copy = join(root, 'copy');
    cpSync(original, copy, { recursive: true });
    const workspace = resolveIn(copy);

    expect(() =>
      linkWorkspace(home, LOCK, { workspace, target: target(id), force: false }),
    ).toThrow(`Workspace ${shortId(id)} is still used by ${original}. Pass --force`);
    expect(target(id).record.path).toBe(original);

    const linked = linkWorkspace(home, recordingLock(), {
      workspace,
      target: target(id),
      force: true,
    });
    expect(linked.record.path).toBe(copy);
    expect(folderStatus(linked.record)).toBe('ok');
    expect(listBoxes(home, id)).toHaveLength(1);
  });

  it('puts the previous marker back when the registry step refuses', () => {
    const old = folder('old');
    const { id } = withBox(old, 'scratch');
    rmSync(old, { recursive: true });
    const here = folder('here');
    const lock = recordingLock((path) => {
      // Another folder claims the workspace between the marker write and the registry write.
      if (REGISTRY_LOCK.test(path) && !existsSync(old)) {
        mkdirSync(old);
        writeMarker(markerDirectory('scratch', old), id, LOCK);
      }
    });

    expect(() =>
      linkWorkspace(home, lock, {
        workspace: resolveIn(here, 'scratch'),
        target: target(id),
        force: false,
      }),
    ).toThrow(`is still used by ${old}`);
    expect(readMarker(join(here, '.abx'))).toBeUndefined();
    expect(target(id).record.path).toBe(old);
  });

  it('excludes a competing marker write until the registry refusal has rolled back', () => {
    const old = folder('old');
    const { id } = withBox(old, 'scratch');
    rmSync(old, { recursive: true });
    const here = folder('here');
    const workspace = resolveIn(here, 'scratch');
    let previous: string | undefined;
    let duringRegistry: string | undefined;
    let competingError: unknown;
    const lock = recordingLock((path) => {
      if (MARKER_LOCK.test(path)) {
        previous = newWorkspace(home, LOCK, workspace, { force: true }).id;
      }

      if (REGISTRY_LOCK.test(path)) {
        duringRegistry = readMarker(workspace.markerDirectory);
        try {
          newWorkspace(home, lock, workspace, { force: true });
        } catch (error) {
          competingError = error;
        }

        throw new Error('Registry lock refused.');
      }
    });
    const request = { workspace, target: target(id), force: false };

    expect(() => linkWorkspace(home, lock, request)).toThrow('Registry lock refused.');
    expect(duringRegistry).toBe(id);
    expect(competingError).toMatchObject({ code: 'lock-busy' });
    expect(previous).toBeDefined();
    expect(readMarker(workspace.markerDirectory)).toBe(previous);
    expect(target(id).record.path).toBe(old);

    const linked = linkWorkspace(home, LOCK, request);
    expect(linked.previous).toBe(previous);
    expect(readMarker(workspace.markerDirectory)).toBe(id);
    expect(target(id).record.path).toBe(here);
  });
});

describe('newWorkspace', () => {
  it('gives a copy its own workspace and leaves the original and its boxes alone', () => {
    const original = createRepo('app');
    const { id, box } = withBox(original, 'git');
    const boxDirectory = findBoxDirectory(home, id, box.name);
    const copy = join(root, 'copy');
    cpSync(original, copy, { recursive: true });

    const created = newWorkspace(home, recordingLock(), resolveIn(copy), { force: false });
    expect(created.id).not.toBe(id);
    expect(created.previous).toMatchObject({ id, record: { path: original } });
    expect(readMarker(join(copy, '.git', 'abx'))).toBe(created.id);
    expect(readMarker(join(original, '.git', 'abx'))).toBe(id);
    expect(target(id).record.path).toBe(original);
    expect(findBoxDirectory(home, id, box.name)).toBe(boxDirectory);
    expect(findWorkspace(home, created.id)).toBeUndefined();
  });

  it('refuses the owner of live boxes without --force, and link brings them back', () => {
    const here = folder('here');
    const { id } = withBox(here, 'scratch');
    const workspace = resolveIn(here, 'scratch');
    expect(() => newWorkspace(home, LOCK, workspace, { force: false })).toThrow(
      `This folder owns workspace ${shortId(id)}, which has 1 live box.`,
    );
    expect(readMarker(join(here, '.abx'))).toBe(id);

    const created = newWorkspace(home, LOCK, workspace, { force: true });
    expect(readMarker(join(here, '.abx'))).toBe(created.id);

    linkWorkspace(home, LOCK, { workspace, target: target(id), force: false });
    expect(readMarker(join(here, '.abx'))).toBe(id);
  });

  it('checks again inside the marker lock', () => {
    const here = folder('here');
    const id = registerWorkspace(home, here, 'scratch');
    const lock = recordingLock((path) => {
      // A box is created here between the first check and the marker write.
      if (MARKER_LOCK.test(path) && listBoxes(home, id).length === 0) {
        storeBox(home, { ...makeBox('late'), workspaceId: id, base: null });
      }
    });
    expect(() => newWorkspace(home, lock, resolveIn(here, 'scratch'), { force: false })).toThrow(
      'which has 1 live box',
    );
    expect(readMarker(join(here, '.abx'))).toBe(id);
  });

  it('writes a marker in a folder that has none', () => {
    const here = folder('fresh');
    const created = newWorkspace(home, LOCK, resolveIn(here, 'scratch'), { force: false });
    expect(created.previous).toBeUndefined();
    expect(readMarker(join(here, '.abx'))).toBe(created.id);
  });
});

describe('folderStatus', () => {
  it('reports ok, a missing folder and a marker with another id', () => {
    const here = folder('here');
    const id = registerWorkspace(home, here, 'scratch');
    expect(folderStatus(target(id).record)).toBe('ok');
    writeMarker(join(here, '.abx'), randomUUID(), LOCK, { replace: true });
    expect(folderStatus(target(id).record)).toBe('id-differs');
    rmSync(here, { recursive: true });
    expect(folderStatus(target(id).record)).toBe('missing-folder');
  });
});
