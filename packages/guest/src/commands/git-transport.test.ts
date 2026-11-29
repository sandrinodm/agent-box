import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { gitPack } from './git-pack.ts';
import { gitSeed } from './git-seed.ts';

const BUNDLE_MODE_MASK = 0o777;
const EXPECTED_BUNDLE_MODE = 0o600;
const BASE_REF = 'refs/agent-box/base';
const TASK_BRANCH = 'agent-box/demo';
const TASK_REF = `refs/heads/${TASK_BRANCH}`;

type BaseBundleFixture = {
  readonly base: string;
  readonly bundlePath: string;
};

let rootDir: string;
let originalCwd: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'abx-git-transport-'));
  originalCwd = process.cwd();
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(rootDir, { recursive: true, force: true });
});

function git(cwd: string, args: ReadonlyArray<string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createBaseBundle(): BaseBundleFixture {
  const hostRepo = join(rootDir, 'host');
  mkdirSync(hostRepo);
  git(hostRepo, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(join(hostRepo, 'README.md'), 'hello\n');
  git(hostRepo, ['add', 'README.md']);
  git(hostRepo, ['commit', '--quiet', '-m', 'initial']);
  const base = git(hostRepo, ['rev-parse', 'HEAD']);
  git(hostRepo, ['update-ref', BASE_REF, base]);
  const bundlePath = join(rootDir, 'base.bundle');
  git(hostRepo, ['bundle', 'create', bundlePath, BASE_REF]);
  return { base, bundlePath };
}

describe('gitSeed and gitPack', () => {
  it('seeds an empty directory from a bundle and packs guest commits within the byte limit', async () => {
    const { base, bundlePath } = createBaseBundle();
    const guestWork = join(rootDir, 'guest-work');
    mkdirSync(guestWork);
    process.chdir(guestWork);

    gitSeed({
      bundle: bundlePath,
      base,
      sourceRef: BASE_REF,
      branch: TASK_BRANCH,
      format: 'sha1',
    });

    expect(readFileSync(join(guestWork, 'README.md'), 'utf8')).toBe('hello\n');
    expect(git(guestWork, ['branch', '--show-current'])).toBe(TASK_BRANCH);
    expect(git(guestWork, ['config', '--local', 'user.name'])).toBe('agent-box');
    expect(git(guestWork, ['config', '--local', 'user.email'])).toBe('agent-box@localhost');

    writeFileSync(join(guestWork, 'feature.txt'), 'new work\n');
    git(guestWork, ['add', 'feature.txt']);
    git(guestWork, ['commit', '--quiet', '-m', 'add feature']);

    const outBundle = join(rootDir, 'candidate.bundle');
    await gitPack({
      ref: TASK_REF,
      base,
      output: outBundle,
      maxBytes: 1024 * 1024,
    });

    const bundleStat = statSync(outBundle);
    expect(bundleStat.mode & BUNDLE_MODE_MASK).toBe(EXPECTED_BUNDLE_MODE);
    expect(bundleStat.size).toBeGreaterThan(0);
    const verified = git(guestWork, ['bundle', 'list-heads', outBundle]);
    expect(verified).toContain(TASK_REF);

    // Verify exact byte-cap acceptance at bundleStat.size and rejection at bundleStat.size - 1.
    const exactBundle = join(rootDir, 'exact.bundle');
    await gitPack({
      ref: TASK_REF,
      base,
      output: exactBundle,
      maxBytes: bundleStat.size,
    });
    expect(statSync(exactBundle).size).toBe(bundleStat.size);

    const overflowBundle = join(rootDir, 'overflow.bundle');
    await expect(
      gitPack({
        ref: TASK_REF,
        base,
        output: overflowBundle,
        maxBytes: bundleStat.size - 1,
      }),
    ).rejects.toThrow(`Git bundle exceeded maximum size of ${bundleStat.size - 1} bytes`);
    expect(existsSync(overflowBundle)).toBe(false);
  });

  it('refuses to seed a non-empty working directory', () => {
    const { base, bundlePath } = createBaseBundle();
    const nonEmptyWork = join(rootDir, 'non-empty');
    mkdirSync(nonEmptyWork);
    writeFileSync(join(nonEmptyWork, 'existing.txt'), 'keep\n');
    process.chdir(nonEmptyWork);

    expect(() =>
      gitSeed({
        bundle: bundlePath,
        base,
        sourceRef: BASE_REF,
        branch: TASK_BRANCH,
        format: 'sha1',
      }),
    ).toThrow('non-empty working directory');
  });

  it('refuses to overwrite an existing output bundle path and cleans up on git failure', async () => {
    const { base, bundlePath } = createBaseBundle();
    const guestWork = join(rootDir, 'guest-existing');
    mkdirSync(guestWork);
    process.chdir(guestWork);
    gitSeed({
      bundle: bundlePath,
      base,
      sourceRef: BASE_REF,
      branch: TASK_BRANCH,
      format: 'sha1',
    });

    const existingOut = join(rootDir, 'existing.bundle');
    writeFileSync(existingOut, 'already here');
    expect(() =>
      gitPack({
        ref: TASK_REF,
        base,
        output: existingOut,
        maxBytes: 1024 * 1024,
      }),
    ).toThrow('EEXIST');
    expect(readFileSync(existingOut, 'utf8')).toBe('already here');

    const failedOut = join(rootDir, 'failed.bundle');
    await expect(
      gitPack({
        ref: 'refs/heads/does-not-exist',
        base,
        output: failedOut,
        maxBytes: 1024 * 1024,
      }),
    ).rejects.toThrow('git bundle create failed');
    expect(existsSync(failedOut)).toBe(false);
  });
});
