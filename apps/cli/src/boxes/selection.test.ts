import type { Repository } from '@agent-box/git';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { BoxContext } from './host.ts';

import { noManagedBoxes, resolveBoxName } from './selection.ts';
import { storeBox } from './state.fixture.ts';
import { LOCK, makeBackend, makeBox, REPO_ID } from './stop.fixture.ts';

const BRANCH = 'refs/heads/fix-login';
const SCRATCH_REPO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REPO: Repository = {
  root: '/src/app',
  gitDir: '/src/app/.git',
  commonDir: '/src/app/.git',
  objects: '/src/app/.git/objects',
  base: '7ed015a773180ed678a1a024d4f374ba20b0228c',
  branch: BRANCH,
  format: 'sha1',
};
const BACKEND = makeBackend([], []);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'abx-selection-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const gitContext = (): BoxContext => ({
  home,
  backend: BACKEND,
  lock: LOCK,
  workspaceId: REPO_ID,
  kind: 'git',
  repo: REPO,
});

const scratchContext = (): BoxContext => ({
  home,
  backend: BACKEND,
  lock: LOCK,
  workspaceId: SCRATCH_REPO,
  kind: 'scratch',
  repo: null,
});

const save = (name: string): void => {
  storeBox(home, makeBox(name));
};

describe('resolveBoxName', () => {
  it('returns an explicit name without checking that it exists', () => {
    expect(resolveBoxName(gitContext(), 'anything', { create: false })).toBe('anything');
    expect(resolveBoxName(gitContext(), 'anything', { create: true })).toBe('anything');
  });

  it('selects the only box in the workspace', () => {
    save('only');
    expect(resolveBoxName(gitContext(), undefined, { create: false })).toBe('only');
    expect(resolveBoxName(gitContext(), undefined, { create: true })).toBe('only');
  });

  it('asks the user to choose when several boxes exist', () => {
    save('first');
    save('second');
    for (const create of [true, false]) {
      expect(() => resolveBoxName(gitContext(), undefined, { create })).toThrow(
        /^Choose a box: (first, second|second, first)\.$/u,
      );
    }
  });

  it('derives a name from the branch for a new Git box', () => {
    expect(resolveBoxName(gitContext(), undefined, { create: true })).toBe('fix-login');
  });

  it('generates a task name for a new scratch box', () => {
    expect(resolveBoxName(scratchContext(), undefined, { create: true })).toMatch(
      /^task-[a-f0-9]{8}$/u,
    );
  });

  it('refuses to invent a name when the box must already exist', () => {
    expect(() => resolveBoxName(gitContext(), undefined, { create: false })).toThrow(
      'This repository has no managed boxes.',
    );
    expect(() => resolveBoxName(scratchContext(), undefined, { create: false })).toThrow(
      'This scratch directory has no managed boxes.',
    );
  });
});

describe('noManagedBoxes', () => {
  it('names the kind of workspace', () => {
    expect(noManagedBoxes('git').message).toBe('This repository has no managed boxes.');
    expect(noManagedBoxes('scratch').message).toBe('This scratch directory has no managed boxes.');
  });
});
