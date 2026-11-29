import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import {
  TEST_TASK_REF,
  withFixture,
  commit,
  changeFile,
  bundleTip,
  reviewFixture,
  git,
} from './git.fixture.ts';

describe('Git candidate tree', () => {
  it('refuses Git LFS declarations and pointers', () => {
    withFixture((fixture) => {
      const candidate = changeFile(
        fixture,
        '.gitattributes',
        '*.bin filter=lfs diff=lfs merge=lfs\n',
      );
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git LFS/);
    });
    withFixture((fixture) => {
      const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:abcd\nsize 1\n';
      const candidate = changeFile(fixture, 'binary.bin', pointer);
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git LFS/);
    });
  });

  it('refuses a submodule and a renamed bare Git directory', () => {
    withFixture((fixture) => {
      const { guest, repo } = fixture;
      git(guest, ['update-index', '--add', '--cacheinfo', `160000,${repo.base},module`]);
      git(guest, ['commit', '-qm', 'submodule']);
      expect(() => reviewFixture(fixture, bundleTip(fixture))).toThrow(/submodule/);
    });
    withFixture((fixture) => {
      const { guest } = fixture;
      const folder = join(guest, 'hidden');
      mkdirSync(join(folder, 'objects'), { recursive: true });
      mkdirSync(join(folder, 'refs'), { recursive: true });
      writeFileSync(join(folder, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(folder, 'objects', 'keep'), 'object\n');
      const candidate = changeFile(fixture, 'hidden/refs/main', 'fake\n');
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git directory/);
    });
  });

  it('refuses a Git directory with an external common-directory pointer', () => {
    withFixture((fixture) => {
      const folder = join(fixture.guest, 'looks-ordinary');
      mkdirSync(folder);
      writeFileSync(join(folder, 'HEAD'), 'ref: refs/heads/main\n');
      const candidate = changeFile(fixture, 'looks-ordinary/commondir', '../.git\n');
      expect(() => reviewFixture(fixture, candidate)).toThrow(/Git directory/);
    });
  });

  it('refuses symlinks outside the repository and accepts tracked internal links', () => {
    withFixture((fixture) => {
      symlinkSync('../outside', join(fixture.guest, 'link'));
      commit(fixture.guest, 'outside symlink');
      expect(() => reviewFixture(fixture, bundleTip(fixture))).toThrow(/Symlink/);
    });
    withFixture((fixture) => {
      symlinkSync('tracked.txt', join(fixture.guest, 'link'));
      commit(fixture.guest, 'internal symlink');
      const candidate = bundleTip(fixture);
      expect(reviewFixture(fixture, candidate).token.candidate).toBe(candidate);
    });
  });

  it('refuses paths that collide by case or canonical Unicode decomposition', () => {
    for (const names of [
      ['ReadMe', 'README'],
      ['caf\u00e9', 'cafe\u0301'],
    ]) {
      withFixture((fixture) => {
        const { guest, repo } = fixture;
        const blob = git(guest, ['rev-parse', 'HEAD:tracked.txt']);
        const records = names.map((name) => `100644 blob ${blob}\t${name}`).join('\n');
        const tree = git(guest, ['mktree'], `${records}\n`);
        const tip = git(guest, ['commit-tree', tree, '-p', repo.base, '-m', 'collision']);
        git(guest, ['update-ref', TEST_TASK_REF, tip]);
        expect(() => reviewFixture(fixture, bundleTip(fixture))).toThrow(
          /Case or Unicode collision/,
        );
      });
    }
  });
});
