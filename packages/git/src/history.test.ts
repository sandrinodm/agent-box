import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import {
  TEST_REMOTE_BRANCH,
  CANDIDATE_CONTENT,
  withFixture,
  commit,
  changeFile,
  bundleTip,
  reviewFixture,
  advanceDestination,
  stageMode,
  gitResult,
  git,
} from './git.fixture.ts';
import { landCandidate } from './land.ts';

describe('Reviewing newly reachable history', () => {
  it('shows and confirms execution-sensitive paths added and removed before a fast-forward', () => {
    withFixture((fixture) => {
      const { repo, guest, staging } = fixture;
      const path = '.github/workflows/temporary.yml';
      const content = 'run: echo history-only\n';
      mkdirSync(join(guest, '.github', 'workflows'), { recursive: true });
      const addition = changeFile(fixture, path, content);
      rmSync(join(guest, path));
      commit(guest, 'remove temporary CI config');
      const candidate = bundleTip(fixture);
      const review = reviewFixture(fixture, candidate);
      expect(review.diff).toContain('Newly reachable Git history');
      expect(review.diff).toContain(addition);
      expect(review.diff).toContain(`+${content}`);
      expect(review.stat).toContain(`A ${path}`);
      expect(review.stat).toContain(`D ${path}`);
      expect(review.executablePaths).toEqual([path]);
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow(/executable/);
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);

      expect(
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: true,
        }),
      ).toBe(candidate);
      expect(git(repo.root, ['show', `${addition}:${path}`])).toBe(content.trim());
      expect(existsSync(join(repo.root, path))).toBe(false);
    });
  });

  it('reviews each parent of a newly reachable merge commit', () => {
    withFixture((fixture) => {
      const { repo, guest, staging } = fixture;
      git(guest, ['switch', '-qc', 'side']);
      writeFileSync(join(guest, 'side.txt'), 'side branch\n');
      commit(guest, 'side work');
      const sideTip = git(guest, ['rev-parse', 'HEAD']);
      git(guest, ['switch', '-q', TEST_REMOTE_BRANCH]);
      const task = changeFile(fixture, 'task.txt', 'task branch\n');
      git(guest, ['merge', '--no-ff', '--no-commit', 'side']);
      writeFileSync(join(guest, 'Makefile'), 'all:\n\techo temporary build\n');
      commit(guest, 'merge with historical Makefile');
      const merged = git(guest, ['rev-parse', 'HEAD']);
      rmSync(join(guest, 'Makefile'));
      commit(guest, 'remove Makefile');
      const candidate = bundleTip(fixture);
      const host = advanceDestination(fixture);
      const review = stageMode(fixture, host, candidate, 'merge');
      expect(review.diff).toContain(`commit ${merged}`);
      expect(review.diff).toContain(`Changes from ${task}`);
      expect(review.diff).toContain(`Changes from ${sideTip}`);
      expect(review.diff).toContain('+\techo temporary build');
      expect(review.stat).toContain('A Makefile');
      expect(review.executablePaths).toContain('Makefile');
      expect(() =>
        landCandidate(host, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toThrow(/executable/);
      expect(
        landCandidate(host, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: true,
          mode: 'merge',
        }),
      ).toBe(review.token.result);
      expect(git(repo.root, ['show', `${merged}:Makefile`])).toContain('echo temporary build');
    });
  });

  it('keeps squash review and promotion limited to the resulting tree', () => {
    withFixture((fixture) => {
      const { repo, guest, staging } = fixture;
      const addition = changeFile(fixture, 'Makefile', 'historical content\n');
      rmSync(join(guest, 'Makefile'));
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      const review = stageMode(fixture, repo, candidate, 'squash');
      expect(review.diff).toContain(CANDIDATE_CONTENT.trim());
      expect(review.diff).not.toContain('historical content');
      expect(review.stat).not.toContain('Makefile');
      expect(review.executablePaths).toEqual([]);

      landCandidate(repo, staging, {
        base: repo.base,
        readGuestTip: () => candidate,
        allowExecutablePaths: false,
        mode: 'squash',
      });
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
      expect(gitResult(repo.root, ['cat-file', '-t', addition]).status).not.toBe(0);
      expect(git(repo.root, ['write-tree'])).toBe(review.token.result);
    });
  });

  it('rejects unsafe trees even when the unsafe paths were later removed', () => {
    withFixture((fixture) => {
      const { guest, staging } = fixture;
      mkdirSync(join(guest, 'hidden'));
      writeFileSync(join(guest, 'hidden', 'HEAD'), 'ref: refs/heads/main\n');
      changeFile(fixture, 'hidden/commondir', '../.git\n');
      rmSync(join(guest, 'hidden'), { recursive: true });
      commit(guest, 'remove metadata layout');
      const candidate = bundleTip(fixture);
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git directory/);
      expect(existsSync(staging)).toBe(false);
    });
  });
});
