import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import { GitError } from './errors.ts';
import * as gitCommand from './git-command.ts';
import {
  BASE_CONTENT,
  CANDIDATE_CONTENT,
  withFixture,
  commit,
  changeFile,
  reviewFixture,
  git,
} from './git.fixture.ts';
import { landCandidate, verifyLandedCandidate } from './land.ts';

vi.mock('./git-command.ts', { spy: true });

const isGitError = (value: unknown): value is GitError =>
  typeof value === 'object' &&
  value !== null &&
  'name' in value &&
  value.name === 'GitError' &&
  'code' in value &&
  'paths' in value &&
  'message' in value;

const captureGitError = (run: () => void): GitError => {
  try {
    run();
  } catch (error) {
    if (isGitError(error)) {
      return error;
    }

    throw new Error(`Expected GitError, got ${String(error)}`, { cause: error });
  }

  throw new Error('Expected callback to throw GitError');
};

describe('landCandidate', () => {
  it('preserves the recovery marker when recording the successfully applied result fails', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      const recovery = join(repo.gitDir, 'agent-box-land-recovery');
      const request = { base: repo.base, readGuestTip: () => candidate };

      expect(() =>
        landCandidate(repo, staging, {
          ...request,
          allowExecutablePaths: false,
          onApplied: () => {
            expect(existsSync(recovery)).toBe(true);
            throw new Error('Could not write the receipt.');
          },
        }),
      ).toThrow('Landing was interrupted');
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(candidate);
      expect(existsSync(recovery)).toBe(true);
      expect(() => verifyLandedCandidate(repo, staging, request)).toThrow(
        'Landing was interrupted',
      );
    });
  });

  it('preserves overlapping untracked files and the destination tip', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'same.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      const untracked = join(repo.root, 'same.txt');
      writeFileSync(untracked, 'local\n');

      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow('The candidate overlaps existing worktree paths. Move them before landing.');
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
      expect(readFileSync(untracked, 'utf8')).toBe('local\n');
      expect(existsSync(join(repo.gitDir, 'agent-box-land-recovery'))).toBe(false);
    });
  });

  it('rejects changed guest and host tips before worktree updates', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => repo.base,
          allowExecutablePaths: false,
        }),
      ).toThrow(/box commit changed/);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(BASE_CONTENT);

      writeFileSync(join(repo.root, 'moved.txt'), 'new host commit\n');
      commit(repo.root, 'host advance');
      const moved = git(repo.root, ['rev-parse', 'HEAD']);
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow(/destination branch or tip changed/);
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(moved);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(BASE_CONTENT);
    });
  });

  it('rechecks the guest tip just before the ref transaction', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      let reads = 0;
      const readGuestTip = (): string => {
        reads += 1;
        return reads === 1 ? candidate : repo.base;
      };
      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip,
          allowExecutablePaths: false,
        }),
      ).toThrow(/box commit changed/);
      expect(reads).toBe(2);
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(BASE_CONTENT);
    });
  });

  it('preserves the checked-out tree when another writer holds the destination ref lock', () => {
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      const refLock = join(repo.gitDir, 'refs', 'heads', 'main.lock');
      writeFileSync(refLock, '', { flag: 'wx' });

      expect(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      ).toThrow('Could not lock the reviewed destination branch and tip.');
      expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(BASE_CONTENT);
      expect(existsSync(refLock)).toBe(true);
      expect(existsSync(join(repo.gitDir, 'agent-box-land-recovery'))).toBe(false);
    });
  });

  it('leaves recovery evidence if the branch transaction fails after updating the worktree', async () => {
    const { runGitScript } = await vi.importActual<typeof gitCommand>('./git-command.ts');
    withFixture((fixture) => {
      const { repo, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      reviewFixture(fixture, candidate);
      const recovery = join(repo.gitDir, 'agent-box-land-recovery');
      const refLock = join(repo.gitDir, 'refs', 'heads', 'main.lock');
      // The real read-tree runs with the recovery marker in place. Remove the prepared
      // lock when it succeeds, before the transaction driver can send Git its commit.
      const interrupt = vi
        .spyOn(gitCommand, 'runGitScript')
        .mockImplementation((script, args, cwd, extraEnv) => {
          if (extraEnv?.ABX_RECOVERY_FILE !== recovery) {
            return runGitScript(script, args, cwd, extraEnv);
          }

          const gitIndex = args.indexOf(gitCommand.GIT_BINARY);
          expect(gitIndex).toBeGreaterThan(-1);
          return runGitScript(
            script,
            [
              ...args.slice(0, gitIndex),
              '/bin/sh',
              '-ec',
              'marker=$1 lock=$2; shift 2; if [ ! -f "$marker" ]; then exec "$@"; fi; "$@"; /bin/rm -- "$lock"',
              'git-fixture',
              recovery,
              refLock,
              ...args.slice(gitIndex),
            ],
            cwd,
            extraEnv,
          );
        });
      try {
        expect(() =>
          landCandidate(repo, staging, {
            base: repo.base,
            readGuestTip: () => candidate,
            allowExecutablePaths: false,
          }),
        ).toThrow(/landing was interrupted/i);
        expect(git(repo.root, ['rev-parse', 'HEAD'])).toBe(repo.base);
        expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(CANDIDATE_CONTENT);
        expect(readFileSync(recovery, 'utf8')).toBe(
          `refs/heads/main\n${repo.base}\n${candidate}\nfast-forward\n`,
        );
        expect(() =>
          landCandidate(repo, staging, {
            base: repo.base,
            readGuestTip: () => candidate,
            allowExecutablePaths: false,
          }),
        ).toThrow(/landing was interrupted/i);
      } finally {
        interrupt.mockRestore();
      }
    });
  });

  it('confirms execution-sensitive paths and disables checkout hooks and attribute conversion', () => {
    withFixture((fixture) => {
      const { repo, guest, staging } = fixture;
      const hookDir = join(repo.gitDir, 'custom-hooks');
      mkdirSync(hookDir);
      const marker = join(repo.root, 'host-code-ran');
      writeFileSync(join(hookDir, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, {
        mode: 0o700,
      });
      git(repo.root, ['config', 'core.hooksPath', hookDir]);
      git(repo.root, ['config', 'filter.untrusted.smudge', `touch '${marker}'`]);
      writeFileSync(join(guest, '.gitattributes'), '*.txt filter=untrusted text eol=crlf\n');
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      const review = reviewFixture(fixture, candidate);
      expect(review.executablePaths).toContain('.gitattributes');
      const refusal = captureGitError(() =>
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: false,
        }),
      );
      expect(refusal).toBeInstanceOf(GitError);
      expect(refusal.code).toBe('executable-paths-unconfirmed');
      expect(refusal.paths).toContain('.gitattributes');
      expect(
        refusal.message.startsWith('Confirm changes to these host or CI executable paths first:\n'),
      ).toBe(true);

      expect(
        landCandidate(repo, staging, {
          base: repo.base,
          readGuestTip: () => candidate,
          allowExecutablePaths: true,
        }),
      ).toBe(candidate);
      expect(readFileSync(join(repo.root, 'tracked.txt'), 'utf8')).toBe(CANDIDATE_CONTENT);
      expect(existsSync(marker)).toBe(false);
    });
  });
});
