import type { GitReview } from '@agent-box/git';

import { MAX_BUNDLE_BYTES, taskRef } from '@agent-box/git';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { GitWorkspace } from './git.fixture.ts';

import { commitInGuest, createGitWorkspace, runGit } from './git.fixture.ts';
import { guestTaskTip, landRepository, reviewRepository, seedRepository } from './git.ts';

const BOX = 'fix-auth';

let workspace: GitWorkspace;
let stagingPath: string;

beforeEach(() => {
  workspace = createGitWorkspace();
  stagingPath = join(workspace.root, `${BOX}-box`, 'staging.git');
});

afterEach(() => {
  workspace.cleanup();
});

const request = (mode: 'fast-forward' | 'merge' | 'squash' = 'fast-forward') => ({
  stagingPath,
  base: workspace.repo.base,
  box: BOX,
  mode,
});

const review = (present: (review: GitReview) => void = () => {}): GitReview =>
  reviewRepository(workspace.vm, workspace.repo, { ...request(), present });

describe('seedRepository', () => {
  it('checks the host base commit out as the task branch of an empty guest directory', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    const { guestDir } = workspace;
    expect(runGit(guestDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
      taskRef(BOX).slice('refs/heads/'.length),
    );
    expect(runGit(guestDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
    expect(readFileSync(join(guestDir, 'tracked.txt'), 'utf8')).toBe('base\n');
    expect(runGit(guestDir, ['config', '--local', 'user.name'])).toBe('agent-box');
    expect(runGit(guestDir, ['config', '--local', 'user.email'])).toBe('agent-box@localhost');
  });

  it('removes the guest transfer directory after seeding', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    expect(workspace.vm.scratch).toHaveLength(1);
    const [scratch = ''] = workspace.vm.scratch;
    expect(scratch).toMatch(/^\/tmp\/abx-git\.[A-Za-z0-9]{8}$/u);
    expect(existsSync(scratch)).toBe(false);
  });

  it('refuses to seed a guest directory that already has files and still cleans up', () => {
    writeFileSync(join(workspace.guestDir, 'existing.txt'), 'mine\n');
    expect(() => seedRepository(workspace.vm, workspace.repo, BOX)).toThrow(
      'Could not seed the Git task branch inside the box (exit 1).',
    );
    expect(readFileSync(join(workspace.guestDir, 'existing.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(workspace.guestDir, '.git'))).toBe(false);
    expect(workspace.vm.scratch).toHaveLength(1);
  });

  it('rejects a transfer directory outside the expected guest location', () => {
    workspace.vm.intercept((argv) => argv[0] === 'mktemp', {
      code: 0,
      stdout: '/nonexistent/abx-git.evil\n',
    });
    expect(() => seedRepository(workspace.vm, workspace.repo, BOX)).toThrow(
      'Guest returned an invalid Git transfer directory.',
    );
    expect(workspace.vm.scratch).toEqual([]);
  });

  it('reports a failed transfer directory without leaking guest output', () => {
    workspace.vm.intercept((argv) => argv[0] === 'mktemp', { code: 1, stdout: 'secret' });
    expect(() => seedRepository(workspace.vm, workspace.repo, BOX)).toThrow(
      'Could not prepare Git transfer inside the box (exit 1).',
    );
  });
});

describe('guestTaskTip', () => {
  it('resolves the task branch commit', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    const tip = commitInGuest(workspace, BOX, 'new.txt', 'new\n');
    expect(guestTaskTip(workspace.vm, BOX)).toBe(tip);
    expect(tip).not.toBe(workspace.repo.base);
  });

  it('reports a missing task branch', () => {
    expect(() => guestTaskTip(workspace.vm, BOX)).toThrow(
      'Could not resolve the Git task branch inside the box (exit 128).',
    );
  });

  it('rejects guest output that is not an object id', () => {
    workspace.vm.intercept((argv) => argv.includes('rev-parse'), { code: 0, stdout: 'main\n' });
    expect(() => guestTaskTip(workspace.vm, BOX)).toThrow('Expected a complete Git object ID.');
  });
});

describe('reviewRepository', () => {
  it('reviews an unchanged task branch without transferring a bundle', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    const presented: Array<GitReview> = [];
    const result = review((value) => presented.push(value));
    expect(result.token.candidate).toBe(workspace.repo.base);
    expect(presented).toEqual([result]);
    expect(workspace.vm.copyLimits).toEqual([]);
    expect(workspace.vm.commands.some((command) => command.includes('git-pack'))).toBe(false);
  });

  it('packs the new commits with a bounded size and presents the diff', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    const presented: Array<GitReview> = [];
    const result = review((value) => presented.push(value));
    expect(result.token.candidate).toBe(tip);
    expect(result.diff).toContain('feature.txt');
    expect(presented).toHaveLength(1);
    expect(workspace.vm.copyLimits).toEqual([MAX_BUNDLE_BYTES]);
    const pack = workspace.vm.commands.find((command) => command.includes('git-pack'));
    expect(pack).toContain(String(MAX_BUNDLE_BYTES));
    expect(workspace.vm.scratch).toHaveLength(2);
    for (const path of workspace.vm.scratch) {
      expect(existsSync(path)).toBe(false);
    }
  });

  it('does not authorize a review whose presentation failed', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    expect(() =>
      review(() => {
        throw new Error('Terminal closed.');
      }),
    ).toThrow('Terminal closed.');
    expect(() => landRepository(workspace.vm, workspace.repo, landRequest(false))).toThrow(
      'Git review staging is unavailable.',
    );
  });

  it('reports a failed pack and still removes the guest scratch directory', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    workspace.vm.intercept((argv) => argv.includes('git-pack'), {
      code: 3,
      stdout: '',
    });
    expect(() => review()).toThrow('Could not pack the Git task branch inside the box (exit 3).');
    expect(workspace.vm.scratch.length).toBeGreaterThan(1);
  });
});

const landRequest = (allowExecutablePaths: boolean) => ({
  ...request(),
  allowExecutablePaths,
});

describe('landRepository', () => {
  it('lands the reviewed commit and returns the host and guest commits', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    const tip = commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    const landed = landRepository(workspace.vm, workspace.repo, landRequest(false));
    expect(landed.guest).toBe(tip);
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(landed.host);
    expect(readFileSync(join(workspace.hostDir, 'feature.txt'), 'utf8')).toBe('feature\n');
  });

  it('refuses to land while the guest has uncommitted work', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    writeFileSync(join(workspace.guestDir, 'scratch.txt'), 'untracked\n');
    expect(() => landRepository(workspace.vm, workspace.repo, landRequest(false))).toThrow(
      'Commit or remove outstanding Git changes in the box before landing.',
    );
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
  });

  it('refuses a guest commit that differs from the reviewed one', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    commitInGuest(workspace, BOX, 'feature.txt', 'feature\n');
    review();
    commitInGuest(workspace, BOX, 'sneaky.txt', 'after review\n');
    expect(() => landRepository(workspace.vm, workspace.repo, landRequest(false))).toThrow(
      'The box commit changed since the review.',
    );
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(workspace.repo.base);
  });

  it('refuses execution-sensitive changes unless they were allowed', () => {
    seedRepository(workspace.vm, workspace.repo, BOX);
    commitInGuest(workspace, BOX, 'Makefile', 'all:\n\ttrue\n');
    review();
    expect(() => landRepository(workspace.vm, workspace.repo, landRequest(false))).toThrow(
      /Makefile/u,
    );
    const landed = landRepository(workspace.vm, workspace.repo, landRequest(true));
    expect(runGit(workspace.hostDir, ['rev-parse', 'HEAD'])).toBe(landed.host);
  });
});
