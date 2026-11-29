import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import {
  CANDIDATE_CONTENT,
  withFixture,
  commit,
  changeFile,
  advanceDestination,
  stageMode,
  gitResult,
  git,
} from './git.fixture.ts';
import { landCandidate } from './land.ts';
import { inspectRepository } from './repository.ts';

describe('Reviewing a prepared merge or squash', () => {
  it('merges divergent history with the exact reviewed parents and tree', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'from-task.txt', CANDIDATE_CONTENT);
      const host = advanceDestination(fixture);
      stageMode(fixture, host, candidate, 'fast-forward');
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow(/cannot fast-forward/);
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toThrow(expect.objectContaining({ code: 'landing-mode-mismatch', mode: 'merge' }));

      const review = stageMode(fixture, host, candidate, 'merge');
      expect(review.diff).toContain('from-task.txt');
      const resultDiff = review.diff.split('Newly reachable Git history')[0];
      expect(resultDiff).not.toContain('from-host.txt');
      expect(review.token.result).not.toBe(candidate);
      expect(
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toBe(review.token.result);
      expect(git(host.root, ['rev-list', '--parents', '-n', '1', 'HEAD'])).toBe(
        `${review.token.result} ${host.base} ${candidate}`,
      );
      expect(readFileSync(join(host.root, 'from-host.txt'), 'utf8')).toBe('host advance\n');
      expect(readFileSync(join(host.root, 'from-task.txt'), 'utf8')).toBe(CANDIDATE_CONTENT);
      expect(git(host.root, ['status', '--porcelain'])).toBe('');
    });
  });

  it('stages the exact reviewed squash while keeping the guest commit outside host history', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'from-task.txt', CANDIDATE_CONTENT);
      const host = advanceDestination(fixture);
      const review = stageMode(fixture, host, candidate, 'squash');
      expect(review.diff).toContain('from-task.txt');
      expect(review.diff).not.toContain('from-host.txt');
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toThrow(expect.objectContaining({ code: 'landing-mode-mismatch', mode: 'merge' }));

      expect(
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'squash',
        }),
      ).toBe(review.token.result);
      expect(git(host.root, ['rev-parse', 'HEAD'])).toBe(host.base);
      expect(git(host.root, ['status', '--porcelain'])).toBe('A  from-task.txt');
      expect(git(host.root, ['write-tree'])).toBe(
        git(fixture.staging, ['rev-parse', `${review.token.result}^{tree}`]),
      );
      expect(gitResult(host.root, ['cat-file', '-t', candidate]).status).not.toBe(0);
    });
  });

  it('refuses stale guest commits and a stale destination in merge mode', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'from-task.txt', CANDIDATE_CONTENT);
      const host = advanceDestination(fixture);
      stageMode(fixture, host, candidate, 'merge');
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => fixture.repo.base,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toThrow(/box commit changed/);

      writeFileSync(join(host.root, 'another-host-file.txt'), 'host again\n');
      commit(host.root, 'another host advance');
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'merge',
        }),
      ).toThrow(/destination branch or tip changed/);
      expect(existsSync(join(host.root, 'from-task.txt'))).toBe(false);
    });
  });

  it('refuses conflicts even if the tree requests an attribute merge driver', () => {
    withFixture((fixture) => {
      const rules = 'tracked.txt merge=union\n';
      writeFileSync(join(fixture.guest, '.gitattributes'), rules);
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      const { repo } = fixture;
      writeFileSync(join(repo.root, '.gitattributes'), rules);
      writeFileSync(join(repo.root, 'tracked.txt'), 'host change\n');
      commit(repo.root, 'host conflict');
      // The ordinary worktree merge honors the union driver for these exact two tips.
      git(repo.root, ['fetch', fixture.bundle, candidate]);
      const union = git(repo.root, ['merge-tree', '--write-tree', 'HEAD', candidate]);
      expect(
        git(repo.root, ['show', union + ':tracked.txt'])
          .split('\n')
          .toSorted(),
      ).toEqual([CANDIDATE_CONTENT.trim(), 'host change'].toSorted());

      const host = inspectRepository(repo.root);
      for (const mode of ['merge', 'squash'] as const) {
        expect(() => stageMode(fixture, host, candidate, mode)).toThrow(/conflict-free/);
      }

      expect(existsSync(fixture.staging)).toBe(false);
      expect(git(host.root, ['rev-parse', 'HEAD'])).toBe(host.base);
    });
  });

  it('refuses a case collision introduced by combining two individually safe trees', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'FILE.txt', CANDIDATE_CONTENT);
      writeFileSync(join(fixture.repo.root, 'file.txt'), 'host advance\n');
      commit(fixture.repo.root, 'host advance');
      const host = inspectRepository(fixture.repo.root);
      expect(() => stageMode(fixture, host, candidate, 'merge')).toThrow(
        /Case or Unicode collision/,
      );
      expect(existsSync(fixture.staging)).toBe(false);
    });
  });

  it('requires confirmation for execution-sensitive squash changes', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'Makefile', 'all:\n\techo build\n');
      const host = advanceDestination(fixture);
      const review = stageMode(fixture, host, candidate, 'squash');
      expect(review.executablePaths).toContain('Makefile');
      expect(() =>
        landCandidate(host, fixture.staging, {
          base: fixture.repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
          mode: 'squash',
        }),
      ).toThrow(/executable/);
      expect(existsSync(join(host.root, 'Makefile'))).toBe(false);

      landCandidate(host, fixture.staging, {
        base: fixture.repo.base,
        readGuestTip: () => candidate,
        allowExecutablePaths: true,
        mode: 'squash',
      });
      expect(git(host.root, ['status', '--porcelain'])).toBe('A  Makefile');
    });
  });
});
