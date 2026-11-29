import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { git } from './git-command.ts';
import { findRepository, inspectRepository } from './repository.ts';

describe('inspectRepository', () => {
  it('directs callers outside a Git checkout to a committed project directory', () => {
    withFolder((dir) => {
      expect(() => inspectRepository(dir)).toThrow(
        'No Git checkout found in the current directory. ' +
          'Change to a project directory with a Git commit and rerun the command.',
      );
      expect(findRepository(dir)).toBeNull();
    });
  });

  it('tells callers on an unborn branch to make an initial commit or switch branches', () => {
    withFolder((dir) => {
      git({ cwd: dir }, ['init', '-qb', 'main']);
      expect(() => inspectRepository(dir)).toThrow(/current Git branch has no commits/);
      expect(() => findRepository(dir)).toThrow(/current Git branch has no commits/);

      git({ cwd: dir }, ['commit', '--allow-empty', '-qm', 'initial commit']);
      git({ cwd: dir }, ['switch', '--orphan', 'empty']);
      expect(() => inspectRepository(dir)).toThrow(/switch to a branch with commits/);
    });
  });

  it('reports a missing commit object as a broken HEAD', () => {
    withFolder((dir) => {
      git({ cwd: dir }, ['init', '-qb', 'main']);
      const missingObject = '1234567890abcdef1234567890abcdef12345678';
      writeFileSync(join(dir, '.git', 'refs', 'heads', 'main'), `${missingObject}\n`);

      expect(() => inspectRepository(dir)).toThrow(/could not resolve HEAD to a commit/);
      expect(() => findRepository(dir)).toThrow(/could not resolve HEAD to a commit/);
    });
  });

  it('keeps a broken worktree pointer distinct from an absent checkout', () => {
    withFolder((dir) => {
      writeFileSync(join(dir, '.git'), 'gitdir: missing.git\n');
      expect(() => inspectRepository(dir)).toThrow('Git rev-parse failed (exit 128).');
      expect(() => findRepository(dir)).toThrow('Git rev-parse failed (exit 128).');
    });
  });

  it('directs callers from a bare repository to a working tree', () => {
    withFolder((dir) => {
      git({ cwd: dir }, ['init', '--bare', '-q']);
      expect(() => inspectRepository(dir)).toThrow('A Git working tree is required.');
      expect(() => findRepository(dir)).toThrow('A Git working tree is required.');
    });
  });

  it('refuses shallow checkouts before exporting history', () => {
    withFolder((dir) => {
      const host = join(dir, 'host');
      git({ cwd: dir }, ['init', '-qb', 'main', host]);
      git({ cwd: host }, ['commit', '--allow-empty', '-qm', 'initial commit']);
      git({ cwd: dir }, [
        '-c',
        'protocol.file.allow=always',
        'clone',
        '-q',
        '--depth=1',
        `file://${host}`,
        'shallow',
      ]);

      const shallow = join(dir, 'shallow');
      expect(() => inspectRepository(shallow)).toThrow(/shallow/);
      expect(() => findRepository(shallow)).toThrow(/shallow/);
    });
  });

  it('discovers a linked worktree from a subdirectory with detached HEAD', () => {
    withFolder((dir) => {
      const checkout = join(dir, 'checkout');
      git({ cwd: dir }, ['init', '-qb', 'main', checkout]);
      git({ cwd: checkout }, ['commit', '--allow-empty', '-qm', 'initial commit']);
      const main = inspectRepository(checkout);
      expect(main.branch).toBe('refs/heads/main');

      const linked = join(dir, 'linked');
      const nested = join(linked, 'nested');
      git({ cwd: checkout }, ['worktree', 'add', '--detach', linked]);
      mkdirSync(nested);

      const worktree = inspectRepository(nested);
      expect(worktree.root).toBe(realpathSync(linked));
      expect(worktree.gitDir).not.toBe(main.gitDir);
      expect(worktree.commonDir).toBe(main.commonDir);
      expect(worktree.objects).toBe(main.objects);
      expect(worktree.base).toBe(main.base);
      expect(worktree.branch).toBeNull();
      expect(findRepository(nested)).toEqual(worktree);
    });
  });
});

describe('findRepository', () => {
  it('accepts a directory with ordinary HEAD and objects entries', () => {
    withFolder((dir) => {
      writeFileSync(join(dir, 'HEAD'), 'data\n');
      mkdirSync(join(dir, 'objects'));

      expect(findRepository(dir)).toBeNull();
    });
  });

  it('rejects a directory beneath a damaged Git checkout that Git skips during discovery', () => {
    withFolder((dir) => {
      const nested = join(dir, 'nested');
      mkdirSync(join(dir, '.git'));
      mkdirSync(nested);

      expect(() => findRepository(nested)).toThrow(/No Git checkout found/);
    });
  });

  it('rejects a damaged nested checkout inside a committed checkout', () => {
    withFolder((dir) => {
      git({ cwd: dir }, ['init', '-qb', 'main']);
      git({ cwd: dir }, ['commit', '--allow-empty', '-qm', 'initial commit']);
      const nested = join(dir, 'nested');
      mkdirSync(join(nested, '.git'), { recursive: true });

      expect(inspectRepository(nested).root).toBe(realpathSync(dir));
      expect(() => findRepository(nested)).toThrow('Git skipped a nested checkout');
    });
  });
});

function withFolder(action: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'abx-repository-test-'));
  try {
    action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
