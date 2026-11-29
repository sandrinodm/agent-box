import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

import type { GitSeedPayload } from '../types.ts';

/**
 * Local Git commit author name configured inside every seeded guest repository.
 */
const GUEST_GIT_USER_NAME = 'agent-box';

/**
 * Local Git commit author email configured inside every seeded guest repository.
 */
const GUEST_GIT_USER_EMAIL = 'agent-box@localhost';

/**
 * Initializes an empty working directory as a Git repository seeded from a host-generated bundle
 * and checks out the box's task branch at the requested base commit.
 *
 * Throws an `Error` if the current working directory is not empty or if any Git command fails.
 */
export function gitSeed(payload: GitSeedPayload): void {
  if (readdirSync('.').length > 0) {
    throw new Error('Cannot seed Git repository into a non-empty working directory');
  }

  runGit([
    'init',
    '--quiet',
    '--template=',
    `--object-format=${payload.format}`,
    `--initial-branch=${payload.branch}`,
    '.',
  ]);
  runGit([
    '-c',
    'protocol.file.allow=always',
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    '--',
    payload.bundle,
    payload.sourceRef,
  ]);
  runGit([
    '-c',
    'core.hooksPath=/dev/null',
    'checkout',
    '--quiet',
    '-B',
    payload.branch,
    payload.base,
  ]);
  runGit(['config', '--local', 'user.name', GUEST_GIT_USER_NAME]);
  runGit(['config', '--local', 'user.email', GUEST_GIT_USER_EMAIL]);
}

/**
 * Runs a Git subprocess and throws if it fails to start or exits non-zero.
 */
function runGit(args: ReadonlyArray<string>): void {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error !== undefined) {
    throw new Error(`Failed to execute git: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = result.stderr.trim();
    throw new Error(detail !== '' ? detail : `git exited with status ${result.status}`);
  }
}
