import type { SpawnSyncReturns } from 'node:child_process';

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LandingMode } from './landing-mode.ts';
import type { Repository } from './repository.ts';
import type { GitReview } from './review.ts';

import { inspectRepository, taskRef } from './repository.ts';
import { reviewCandidate } from './review.ts';

export const TEST_REMOTE_BRANCH = 'agent/demo';
export const TEST_TASK_REF = taskRef('demo');
export const BASE_CONTENT = 'base\n';
export const CANDIDATE_CONTENT = 'candidate\n';

export type Fixture = {
  dir: string;
  repo: Repository;
  guest: string;
  bundle: string;
  staging: string;
};

export const withFixture = (action: (fixture: Fixture) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'abx-git-test-'));
  try {
    const host = join(dir, 'host');
    const guest = join(dir, 'guest');
    git(dir, ['init', '-q', '--initial-branch=main', host]);
    configureAuthor(host);
    writeFileSync(join(host, 'tracked.txt'), BASE_CONTENT);
    commit(host, 'base');

    git(dir, ['clone', '-q', host, guest]);
    configureAuthor(guest);
    git(guest, ['checkout', '-qb', TEST_REMOTE_BRANCH]);
    action({
      dir,
      repo: inspectRepository(host),
      guest,
      bundle: join(dir, 'candidate.bundle'),
      staging: join(dir, 'staging.git'),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const configureAuthor = (cwd: string): void => {
  git(cwd, ['config', 'user.name', 'Test Agent']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
};

export const commit = (cwd: string, message: string): void => {
  git(cwd, ['add', '--all']);
  git(cwd, ['commit', '-qm', message]);
};

export const changeFile = (fixture: Fixture, path: string, content: string): string => {
  writeFileSync(join(fixture.guest, path), content);
  commit(fixture.guest, 'candidate');
  return bundleTip(fixture);
};

export const bundleTip = ({ bundle, guest, repo }: Fixture): string => {
  git(guest, ['bundle', 'create', bundle, TEST_TASK_REF, `^${repo.base}`]);
  return git(guest, ['rev-parse', TEST_TASK_REF]);
};

export const reviewFixture = (
  { repo, staging, bundle }: Fixture,
  candidate: string,
  present: (review: GitReview) => void = () => {},
): GitReview =>
  reviewCandidate(repo, staging, {
    input: { base: repo.base, ref: TEST_TASK_REF, candidate, bundle },
    present,
  });

export const advanceDestination = ({ repo }: Fixture): Repository => {
  writeFileSync(join(repo.root, 'from-host.txt'), 'host advance\n');
  commit(repo.root, 'host advance');
  return inspectRepository(repo.root);
};

export const stageMode = (
  fixture: Fixture,
  host: Repository,
  candidate: string,
  mode: LandingMode,
): GitReview =>
  reviewCandidate(host, fixture.staging, {
    input: {
      base: fixture.repo.base,
      candidate,
      ref: TEST_TASK_REF,
      bundle: fixture.bundle,
    },
    present: () => {},
    mode,
  });

export const gitResult = (cwd: string, args: Array<string>, input = ''): SpawnSyncReturns<string> =>
  spawnSync('/usr/bin/git', args, {
    cwd,
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    encoding: 'utf8',
    input,
  });

export const git = (cwd: string, args: Array<string>, input = ''): string => {
  const result = gitResult(cwd, args, input);
  if (result.status !== 0) {
    throw new Error(args.join(' ') + ': ' + result.stderr);
  }

  return result.stdout.trimEnd();
};
