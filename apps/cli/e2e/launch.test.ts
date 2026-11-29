import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const BINARY = join(import.meta.dirname, '../../../build/abx');

describe('compiled launch preflight', () => {
  it('validates a shell invocation without a terminal or guest command before writing state', () => {
    withFolder((dir) => {
      const home = join(dir, 'home');
      const state = join(dir, 'engine');
      const result = spawnSync(BINARY, ['--no-git', 'shell', '--no-tty'], {
        cwd: dir,
        env: {
          ABX_HOME: home,
          ABX_SMOLVM_STATE_DIR: state,
          ABX_SMOLVM: join(dir, 'missing-smolvm'),
        },
      });
      expect(result.status).toBe(125);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toContain('An interactive shell needs a terminal.');

      expect(existsSync(home)).toBe(false);
      expect(existsSync(state)).toBe(false);
      expect(existsSync(join(dir, '.abx'))).toBe(false);
    });
  });

  it('looks for the VM backend when launching outside a Git checkout', () => {
    withFolder((dir) => {
      const state = join(dir, 'state');
      for (const args of [['claude'], ['shell', '--', 'true']]) {
        const result = launch(dir, state, args);
        expect(result.exitCode).toBe(125);
        expect(result.stderr.toString()).toContain('Could not find smolvm.');
      }
    });
  });

  it('bypasses Git discovery when explicitly launching scratch in an unborn checkout', () => {
    withFolder((dir) => {
      git(dir, ['init', '-qb', 'main']);

      for (const args of [
        ['--no-git', 'shell', '--', 'true'],
        ['claude', '--no-git'],
        ['-C', dir, '--no-git', 'claude'],
      ]) {
        const result = launch(dir, join(dir, 'state'), args);
        expect(result.exitCode).toBe(125);
        expect(result.stderr.toString()).toContain('Could not find smolvm.');
      }

      const guest = launch(dir, join(dir, 'state'), ['shell', '--', '--no-git']);
      expect(guest.stderr.toString()).toContain('The current Git branch has no commits.');
      const value = launch(dir, join(dir, 'state'), ['shell', '--session', '--no-git']);
      expect(value.exitCode).toBe(125);
      expect(value.stderr.toString()).toContain('--session requires a value.');
    });
  });

  it('reports an unborn branch and checks the VM backend once the checkout has a commit', () => {
    withFolder((dir) => {
      const state = join(dir, 'state');
      git(dir, ['init', '-qb', 'main']);

      const unborn = launch(dir, state, ['run', 'claude']);
      expect(unborn.exitCode).toBe(125);
      expect(unborn.stderr.toString()).toContain('The current Git branch has no commits.');
      expect(existsSync(state)).toBe(false);

      git(dir, [
        '-c',
        'user.name=Test Agent',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-qm',
        'initial commit',
      ]);
      const committed = launch(dir, state, ['run', 'claude']);
      expect(committed.exitCode).toBe(125);
      expect(committed.stderr.toString()).toContain('Could not find smolvm.');
    });
  });

  it('resolves -C before Git discovery, from any working directory', () => {
    withFolder((dir) => {
      const checkout = join(dir, 'checkout');
      mkdirSync(checkout);
      git(checkout, ['init', '-qb', 'main']);
      const result = launch(dir, join(dir, 'state'), ['-C', checkout, 'run', 'claude']);
      expect(result.exitCode).toBe(125);
      expect(result.stderr.toString()).toContain('The current Git branch has no commits.');
    });
  });
});

function launch(cwd: string, state: string, args: Array<string>) {
  const result = spawnSync(BINARY, args, {
    cwd,
    env: {
      HOME: join(cwd, 'user-home'),
      TMPDIR: cwd,
      ABX_HOME: state,
      ABX_SMOLVM_STATE_DIR: join(cwd, 'engine'),
      ABX_SMOLVM: join(cwd, 'missing-smolvm'),
    },
  });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
}

function git(cwd: string, args: Array<string>): void {
  const result = spawnSync('/usr/bin/git', args, {
    cwd,
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.toString());
  }
}

function withFolder(action: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'abx-launch-test-')));
  try {
    action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
