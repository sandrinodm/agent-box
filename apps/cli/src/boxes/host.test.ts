import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { Host, WorkspaceOptions } from './host.ts';

import { LOCK } from '../lock.fixture.ts';
import { findWorkspace } from '../workspaces/registry.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { createGitWorkspace, runGit } from './git.fixture.ts';
import { repoContext, resolveWorkspace } from './host.ts';
import { storeBox } from './state.fixture.ts';
import { listBoxes } from './state.ts';
import { makeBackend, makeBox } from './stop.fixture.ts';

let root: string;
let home: string;
let userHome: string;
let host: Host;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-host-')));
  home = join(root, 'abx-home');
  userHome = join(root, 'user');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(userHome);
  host = { home, backend: makeBackend([], []), lock: LOCK };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const resolveIn = (cwd: string, options: WorkspaceOptions = {}) =>
  resolveWorkspace({ cwd, home, userHome, ...options });

const folder = (name: string): string => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};

const refusal = (directory: string): string =>
  `abx does not use ${directory} as a workspace. cd into a project folder or pass -C DIR.`;

describe('resolveWorkspace', () => {
  it('resolves a scratch folder through links without writing to it', () => {
    const first = folder('first');
    const alias = join(root, 'alias');
    symlinkSync(first, alias, 'dir');

    const workspace = resolveIn(first);
    expect(workspace).toEqual({
      kind: 'scratch',
      repo: null,
      path: first,
      markerDirectory: join(first, '.abx'),
    });
    expect(resolveIn(alias, { scratch: true })).toEqual(workspace);
    expect(readdirSync(first)).toEqual([]);
  });

  it('refuses the user home, a folder whose marker would be the abx home, and the abx home', () => {
    expect(() => resolveIn(userHome)).toThrow(refusal(userHome));

    const parent = folder('parent');
    const nested = join(parent, '.abx');
    mkdirSync(nested);
    expect(() => resolveWorkspace({ cwd: parent, home: nested, userHome })).toThrow(
      refusal(parent),
    );

    expect(() => resolveIn(home)).toThrow(refusal(home));
    const inside = join(home, 'workspaces');
    mkdirSync(inside);
    expect(() => resolveIn(inside)).toThrow(refusal(inside));
  });

  it('allows a Git checkout at the user home but not one inside the abx home', () => {
    const git = createGitWorkspace();
    try {
      const checkout = realpathSync(git.hostDir);
      expect(resolveWorkspace({ cwd: checkout, home, userHome: checkout }).kind).toBe('git');
      expect(() => resolveWorkspace({ cwd: checkout, home: git.root, userHome })).toThrow(
        refusal(checkout),
      );
    } finally {
      git.cleanup();
    }
  });
});

describe('repoContext', () => {
  it('never writes a marker or a registry entry without create', () => {
    const scratch = folder('scratch');
    expect(repoContext(host, { create: false, workspace: resolveIn(scratch) })).toBeUndefined();
    expect(readdirSync(scratch)).toEqual([]);
    expect(existsSync(join(home, 'workspaces'))).toBe(false);

    // A marker whose id is not registered here selects nothing either.
    const other = mkdtempSync(join(root, 'other-home-'));
    const id = registerWorkspace(other, scratch);
    expect(repoContext(host, { create: false, workspace: resolveIn(scratch) })).toBeUndefined();
    expect(findWorkspace(home, id)).toBeUndefined();
  });

  it('keeps the boxes of a scratch folder that was moved, and records the new path', () => {
    const before = folder('before');
    const created = repoContext(host, { create: true, workspace: resolveIn(before) });
    expect(created?.kind).toBe('scratch');
    const workspaceId = created?.workspaceId ?? '';
    storeBox(home, { ...makeBox('task'), workspaceId, base: null });

    const after = join(root, 'after');
    renameSync(before, after);
    const warnings: Array<string> = [];
    const moved = repoContext(host, {
      create: false,
      workspace: resolveIn(after),
      warn: (message) => warnings.push(message),
    });
    expect(moved?.workspaceId).toBe(workspaceId);
    expect(moved?.directory).toBe(after);
    expect(listBoxes(home, workspaceId).map((box) => box.name)).toEqual(['task']);
    expect(findWorkspace(home, workspaceId)?.record).toMatchObject({ path: after, name: 'after' });
    expect(warnings).toEqual([]);
  });

  it('warns about a copied folder and keeps the recorded path', () => {
    const original = folder('original');
    const id = repoContext(host, { create: true, workspace: resolveIn(original) })?.workspaceId;
    const copy = join(root, 'copy');
    cpSync(original, copy, { recursive: true });

    const warnings: Array<string> = [];
    const copied = repoContext(host, {
      create: false,
      workspace: resolveIn(copy),
      warn: (message) => warnings.push(message),
    });
    expect(copied?.workspaceId).toBe(id ?? '');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(copy);
    expect(warnings[0]).toContain(original);
    expect(warnings[0]).toContain('abx workspace new');
    expect(warnings[0]).toContain('abx workspace link --force');
    expect(findWorkspace(home, id ?? '')?.record.path).toBe(original);
  });

  it('gives linked worktrees of one repository one workspace', () => {
    const git = createGitWorkspace();
    try {
      const worktree = join(git.root, 'linked');
      runGit(git.hostDir, ['worktree', 'add', '-q', '-b', 'side', worktree]);
      const warnings: Array<string> = [];
      const warn = (message: string): number => warnings.push(message);
      const main = repoContext(host, {
        create: true,
        workspace: resolveIn(git.hostDir),
        warn,
      });
      const linked = repoContext(host, { create: true, workspace: resolveIn(worktree), warn });
      expect(main?.kind).toBe('git');
      expect(linked?.workspaceId).toBe(main?.workspaceId ?? '');
      expect(warnings).toEqual([]);
      const record = findWorkspace(home, main?.workspaceId ?? '')?.record;
      expect(record?.path).toBe(realpathSync(git.hostDir));
      expect(existsSync(join(git.hostDir, '.git', 'abx', 'workspace.json'))).toBe(true);
    } finally {
      git.cleanup();
    }
  });

  it('refuses a marker whose id is registered as the other kind', () => {
    const scratch = folder('scratch');
    const id = registerWorkspace(home, folder('repository'), 'git');
    registerWorkspace(mkdtempSync(join(root, 'other-home-')), scratch, 'scratch', id);
    expect(() => repoContext(host, { create: false, workspace: resolveIn(scratch) })).toThrow(
      'names a Git repository',
    );
  });
});
