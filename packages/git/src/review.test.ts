import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import {
  CANDIDATE_CONTENT,
  withFixture,
  changeFile,
  reviewFixture,
  gitResult,
  git,
} from './git.fixture.ts';
import { landCandidate } from './land.ts';

describe('reviewCandidate', () => {
  it('authorizes a review only after the presenter succeeds', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      expect(() =>
        reviewFixture(fixture, candidate, (review) => {
          expect(review.diff).toContain(CANDIDATE_CONTENT.trim());
          expect(existsSync(staging)).toBe(false);
          throw new Error('output failed');
        }),
      ).toThrow('output failed');
      expect(existsSync(staging)).toBe(false);
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow(expect.objectContaining({ code: 'review-stale' }));

      reviewFixture(fixture, candidate);
      const file = join(staging, 'agent-box-review');
      const previous = readFileSync(file, 'utf8');
      const next = changeFile(fixture, 'tracked.txt', 'second candidate\n');
      expect(() =>
        reviewFixture(fixture, next, () => {
          throw new Error('output failed');
        }),
      ).toThrow('output failed');
      expect(readFileSync(file, 'utf8')).toBe(previous);
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => next,
          allowExecutablePaths: false,
        }),
      ).toThrow(/box commit changed/);
      expect(
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toBe(candidate);
    });
  });

  it('rejects a legacy on-disk review without output and history evidence', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      const file = join(staging, 'agent-box-review');
      const current = readFileSync(file, 'utf8');
      writeFileSync(file, current.slice(current.indexOf('\n') + 1));

      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow(expect.objectContaining({ code: 'review-stale', message: 'Invalid Git review.' }));
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
    });
  });

  it('stages separately and fast-forwards the exact review while preserving untracked files', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      const review = reviewFixture(fixture, candidate);
      expect(review.diff).toContain('+candidate');
      expect(review.token).toEqual({
        base: repo.base,
        candidate,
        destRef: 'refs/heads/main',
        expectedDestTip: repo.base,
        mode: 'fast-forward',
        result: candidate,
      });
      expect(gitResult(repo.root, ['cat-file', '-t', candidate]).status).not.toBe(0);
      expect(existsSync(join(staging, 'objects', 'info', 'alternates'))).toBe(false);

      const untracked = join(repo.root, 'local.txt');
      writeFileSync(untracked, 'local\n');
      expect(
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toBe(candidate);
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(candidate);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(CANDIDATE_CONTENT);
      expect(readFileSync(untracked, 'utf8')).toBe('local\n');
      expect(existsSync(join(repo.gitDir, 'agent-box-land-recovery'))).toBe(false);
    });
  });
});
