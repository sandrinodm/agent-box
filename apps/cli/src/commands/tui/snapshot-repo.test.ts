import { systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { readRepoInfo } from './snapshot-repo.ts';

const GIT_BINARY = systemToolPath('/usr/bin/git');

const GIT_ENV = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
} as const satisfies Record<string, string>;

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  const result = spawnSync(GIT_BINARY, args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }

  return result.stdout;
}

function createRepo(root: string): void {
  runGit(root, ['init', '-b', 'main']);
  writeFileSync(join(root, 'tracked.txt'), 'initial\n');
  runGit(root, ['add', 'tracked.txt']);
  runGit(root, ['commit', '-m', 'initial']);
}

function listFiles(directory: string, prefix = ''): Array<string> {
  const entries = readdirSync(directory, { withFileTypes: true }).toSorted((left, right) =>
    left.name.localeCompare(right.name),
  );
  const paths: Array<string> = [];
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...listFiles(full, relative));
    } else {
      paths.push(relative);
    }
  }

  return paths;
}

function withCwd<T>(directory: string, action: () => T): T {
  const original = process.cwd();
  process.chdir(directory);
  try {
    return action();
  } finally {
    process.chdir(original);
  }
}

describe('readRepoInfo hardened dirty count', () => {
  it('counts dirty paths without executing malicious filters/fsmonitor or mutating objects', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-snapshot-repo-'));
    const repoDir = realpathSync(temp);
    const sentinel = join(repoDir, 'pwned-sentinel');
    try {
      createRepo(repoDir);
      writeFileSync(join(repoDir, '.gitattributes'), '* filter=pwn\n');
      runGit(repoDir, ['add', '.gitattributes']);
      runGit(repoDir, ['commit', '-m', 'add gitattributes']);

      const configPath = join(repoDir, '.git', 'config');
      const maliciousConfig = [
        '[filter "pwn"]',
        `\tclean = touch ${sentinel}`,
        `\tsmudge = touch ${sentinel}`,
        '[core]',
        `\tfsmonitor = touch ${sentinel}`,
      ].join('\n');
      writeFileSync(configPath, `${maliciousConfig}\n`, { flag: 'a' });

      writeFileSync(join(repoDir, 'tracked.txt'), 'modified\n');
      writeFileSync(join(repoDir, 'untracked.txt'), 'new file\n');

      const objectsDir = join(repoDir, '.git', 'objects');
      const objectsBefore = listFiles(objectsDir);

      const reading = withCwd(repoDir, () => readRepoInfo({ scratch: false }, new Map()));
      expect(reading.reason).toBeNull();
      expect(reading.repo).toMatchObject({
        kind: 'git',
        workspacePath: repoDir,
        checkoutPath: repoDir,
        branch: 'main',
        dirtyCount: 2,
      });
      expect(existsSync(sentinel)).toBe(false);
      expect(listFiles(objectsDir)).toEqual(objectsBefore);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('returns dirtyCount 0 for a clean repository', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-snapshot-clean-'));
    const repoDir = realpathSync(temp);
    try {
      createRepo(repoDir);
      const reading = withCwd(repoDir, () => readRepoInfo({ scratch: false }, new Map()));
      expect(reading.reason).toBeNull();
      expect(reading.repo?.dirtyCount).toBe(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('returns dirtyCount null when the index file is corrupt or symlinked', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-snapshot-index-'));
    const repoDir = realpathSync(temp);
    const indexPath = join(repoDir, '.git', 'index');
    try {
      createRepo(repoDir);
      writeFileSync(indexPath, 'not-a-valid-git-index');
      const corrupt = withCwd(repoDir, () => readRepoInfo({ scratch: false }, new Map()));
      expect(corrupt.repo?.dirtyCount).toBeNull();

      const targetFile = join(repoDir, 'fake-index');
      writeFileSync(targetFile, 'fake');
      unlinkSync(indexPath);
      symlinkSync(targetFile, indexPath);
      const symlinked = withCwd(repoDir, () => readRepoInfo({ scratch: false }, new Map()));
      expect(symlinked.repo?.dirtyCount).toBeNull();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'returns dirtyCount null when the index file is unreadable',
    () => {
      const temp = mkdtempSync(join(tmpdir(), 'abx-snapshot-unreadable-'));
      const repoDir = realpathSync(temp);
      const indexPath = join(repoDir, '.git', 'index');
      try {
        createRepo(repoDir);
        chmodSync(indexPath, 0o000);
        const unreadable = withCwd(repoDir, () => readRepoInfo({ scratch: false }, new Map()));
        expect(unreadable.repo?.dirtyCount).toBeNull();
      } finally {
        try {
          chmodSync(indexPath, 0o600);
        } catch {
          // Ignore cleanup permission reset errors.
        }

        rmSync(temp, { recursive: true, force: true });
      }
    },
  );
});
