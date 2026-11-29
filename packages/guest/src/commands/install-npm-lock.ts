import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { InstallAgentPayload } from '../types.ts';

import { isOwnedFile, ownedDirectory, replaceFile } from '../files.ts';
import piLock from '../npm-lock/pi-1.6.1/package-lock.json' with { type: 'json' };
import piManifest from '../npm-lock/pi-1.6.1/package.json' with { type: 'json' };
import {
  DEFAULT_UMASK,
  EXECUTABLE_MODE_MASK,
  PUBLIC_EXECUTABLE_MODE,
  assertPathAbsent,
  moveDirectory,
} from './install-files.ts';

/**
 * Embedded npm projects with the reviewed path to each installed CLI.
 */
const NPM_LOCKS = {
  /**
   * Pi's reviewed launcher in the Node distribution shared by both Linux architectures.
   */
  'pi-1.6.1': {
    manifest: piManifest,
    lock: piLock,
    launcher: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  },
};

/**
 * Installs the reviewed npm dependency tree without resolving versions or running package scripts.
 */
export function installNpmLock(
  payload: Extract<InstallAgentPayload, { readonly kind: 'npm-lock' }>,
  workDir: string,
): void {
  const { target, executable } = payload;
  const { manifest, lock, launcher } = NPM_LOCKS[payload.profile];
  const previousUmask = process.umask(DEFAULT_UMASK);
  try {
    const targetParent = dirname(target);
    mkdirSync(targetParent, { recursive: true, mode: PUBLIC_EXECUTABLE_MODE });
    ownedDirectory(targetParent);
    ownedDirectory(dirname(executable));
    assertPathAbsent(target);
    assertPathAbsent(executable);

    const project = join(workDir, 'project');
    mkdirSync(project, { mode: PUBLIC_EXECUTABLE_MODE });
    replaceFile(project, 'package.json', JSON.stringify(manifest), { prefix: '.manifest-' });
    replaceFile(project, 'package-lock.json', JSON.stringify(lock), { prefix: '.lock-' });
    runLockedNpm(project, workDir);

    const file = lstatSync(join(project, launcher));
    if (
      !isOwnedFile(file, DEFAULT_UMASK) ||
      file.size === 0 ||
      (file.mode & EXECUTABLE_MODE_MASK) === 0
    ) {
      throw new Error('Invalid launcher in locked npm install');
    }

    moveDirectory(project, target);
    try {
      symlinkSync(join(target, launcher), executable);
    } catch (error) {
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
  } finally {
    process.umask(previousUmask);
  }
}

/**
 * Runs npm against the bundled lockfile with isolated configuration and cache. Redacts child
 * output.
 */
function runLockedNpm(project: string, home: string): void {
  const result = spawnSync(
    'npm',
    [
      'ci',
      '--registry=https://registry.npmjs.org',
      '--strict-ssl',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--globalconfig=/dev/null',
    ],
    {
      cwd: project,
      env: { PATH: process.env.PATH, HOME: home },
      stdio: 'ignore',
    },
  );
  if (result.error !== undefined) {
    throw new Error('Could not execute npm for the locked install');
  }

  if (result.status !== 0) {
    throw new Error(`Locked npm install failed (${result.signal ?? result.status})`);
  }
}
