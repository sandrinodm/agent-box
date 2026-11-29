import { linuxMountType } from '@agent-box/host-platform';
import { existsSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:os', { spy: true });
import { basename, dirname, join } from 'node:path';

import { BASE_REF, MAX_BUNDLE_BYTES, createBaseBundle, gitScratchDirectory } from './bundle.ts';
import {
  CANDIDATE_CONTENT,
  withFixture,
  commit,
  changeFile,
  reviewFixture,
  gitResult,
  git,
} from './git.fixture.ts';

describe('createBaseBundle and bundle transport', () => {
  it('creates Git scratch directories inside the OS temporary directory', () => {
    const temporaryDirectory = mkdtempSync(join(os.tmpdir(), 'abx-bundle-fixture-'));
    const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(temporaryDirectory);
    try {
      const scratch = gitScratchDirectory();
      try {
        expect(dirname(scratch)).toBe(temporaryDirectory);
        expect(basename(scratch)).toMatch(/^abx-git-/u);
        expect(statSync(scratch).isDirectory()).toBe(true);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    } finally {
      tmpdir.mockRestore();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it('warns on Linux tmpfs and keeps the private scratch directory under tmpdir', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const warning = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.mocked(linuxMountType).mockReturnValueOnce('tmpfs');
    try {
      const scratch = gitScratchDirectory();
      try {
        expect(dirname(scratch)).toBe(os.tmpdir());
        expect(statSync(scratch).mode & 0o777).toBe(0o700);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('Bundles use memory'));
      } finally {
        rmSync(scratch, { recursive: true });
      }
    } finally {
      warning.mockRestore();
      platform.mockRestore();
    }
  });

  it('seeds only the exact selected base ancestry', () => {
    withFixture(({ dir, repo }) => {
      git(repo.root, ['checkout', '-qb', 'unrelated']);
      writeFileSync(join(repo.root, 'other.txt'), 'unrelated\n');
      commit(repo.root, 'unrelated');
      const other = git(repo.root, ['rev-parse', 'HEAD']);
      const bundle = join(dir, 'base.bundle');
      createBaseBundle(repo, bundle);

      expect(git(repo.root, ['bundle', 'list-heads', bundle])).toBe(`${repo.base} ${BASE_REF}`);

      const extracted = join(dir, 'extract');
      git(dir, ['init', '--quiet', extracted]);
      git(extracted, ['fetch', bundle, BASE_REF]);
      expect(git(extracted, ['rev-parse', 'FETCH_HEAD'])).toBe(repo.base);
      expect(gitResult(extracted, ['cat-file', '-t', other]).status).not.toBe(0);
    });
  });

  it('refuses oversized or interrupted bundles without promoting a ref', () => {
    withFixture((fixture) => {
      const { bundle, staging } = fixture;
      const candidate = changeFile(fixture, 'tracked.txt', CANDIDATE_CONTENT);
      truncateSync(bundle, MAX_BUNDLE_BYTES + 1);
      expect(() => reviewFixture(fixture, candidate)).toThrow(/regular Git bundle/);
      expect(existsSync(staging)).toBe(false);

      truncateSync(bundle, 80);
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git bundle/);
      expect(existsSync(staging)).toBe(false);
    });
  });
});
