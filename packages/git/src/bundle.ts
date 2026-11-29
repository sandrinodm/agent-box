import { linuxMountType, systemToolPath } from '@agent-box/host-platform';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { GitLocation } from './git-command.ts';
import type { Repository } from './repository.ts';

import { WRITE_BUNDLE } from './generated/scripts.gen.ts';
import { GIT_BINARY, GIT_CONFIG_ARGS, git, runGitScript } from './git-command.ts';
import { objectId } from './repository.ts';
import { inspectTree } from './tree.ts';

/**
 * The maximum bytes copied in one host or guest Git bundle, including its header.
 */
export const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;

/**
 * The single branch named in a host-to-guest base bundle.
 */
export const BASE_REF = 'refs/heads/abx-base';

/**
 * Block size in bytes used by the `write-bundle.sh` helper to enforce `MAX_BUNDLE_BYTES`.
 */
const BUNDLE_BLOCK_BYTES = 512;

/**
 * Create a private scratch directory for Git transports. The caller owns cleanup.
 */
export const gitScratchDirectory = (): string => {
  const directory = tmpdir();
  if (process.platform === 'linux' && linuxMountType(realpathSync(directory)) === 'tmpfs') {
    process.stderr.write(
      'abx: Git scratch is on tmpfs. Bundles use memory. Set TMPDIR to a disk-backed directory to avoid this.\n',
    );
  }

  return mkdtempSync(join(directory, 'abx-git-'));
};

/**
 * Export the selected commit and its reachable history, isolated from other local refs. Throws if
 * the base tree has unsupported content or packing exceeds the file or time limit.
 */
export const createBaseBundle = (repo: Repository, output: string, base = repo.base): void => {
  const scratch = gitScratchDirectory();
  try {
    const bare = join(scratch, 'base.git');
    initBare(bare, repo.format);
    const location = { cwd: scratch, gitDir: bare, objects: repo.objects };
    const commit = objectId(base);
    if (git(location, ['cat-file', '-t', commit]).trim() !== 'commit') {
      throw new Error('Git base must identify a commit.');
    }

    inspectTree(location, commit);
    git(location, ['update-ref', '--no-deref', BASE_REF, commit]);
    createBundle(location, output, BASE_REF);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Initialize an empty bare Git directory with a blank template and explicit object format.
 */
export const initBare = (gitDir: string, format: Repository['format']): void => {
  git({ cwd: dirname(gitDir) }, [
    'init',
    '--bare',
    '--quiet',
    '--template=',
    `--object-format=${format}`,
    '--',
    gitDir,
  ]);
};

/**
 * Create a bounded bundle from the single specified ref, optionally excluding a known base.
 */
export const createBundle = (
  location: GitLocation & { readonly gitDir: string; readonly objects: string },
  output: string,
  ref: string,
  exclude?: string,
): void => {
  const args = [
    systemToolPath(GIT_BINARY),
    ...GIT_CONFIG_ARGS,
    `--git-dir=${location.gitDir}`,
    'bundle',
    'create',
    '-',
    ref,
  ];
  if (exclude !== undefined) {
    args.push(`^${objectId(exclude)}`);
  }

  const env = {
    ABX_BUNDLE_LIMIT_BLOCKS: String(MAX_BUNDLE_BYTES / BUNDLE_BLOCK_BYTES),
    ABX_BUNDLE_OUTPUT: output,
    ABX_GIT_OBJECT_DIR: location.objects,
  };
  if (runGitScript(WRITE_BUNDLE, args, location.cwd, env) !== 0) {
    throw new Error(
      `Git bundle creation failed or exceeded its time or ${MAX_BUNDLE_BYTES}-byte limit.`,
    );
  }

  assertBoundedBundle(output);
};

/**
 * Refuse oversized, empty or nonregular bundle inputs before asking Git to parse them.
 */
export const assertBoundedBundle = (bundle: string): void => {
  const info = lstatSync(bundle);
  if (!info.isFile() || info.size < 1 || info.size > MAX_BUNDLE_BYTES) {
    throw new Error(`Expected a regular Git bundle of up to ${MAX_BUNDLE_BYTES} bytes.`);
  }
};

/**
 * Read the exact single ref of a bundle, verify prerequisites and import its objects without
 * writing a ref or fetching anything over the network.
 */
export const importBundle = (location: GitLocation, bundle: string, ref: string): string => {
  assertBoundedBundle(bundle);
  const header = git(location, ['bundle', 'list-heads', bundle]).trimEnd();
  const separator = header.indexOf(' ');
  if (separator < 0 || header.slice(separator + 1) !== ref) {
    throw new Error('Git bundle does not contain exactly the expected task ref.');
  }

  const commit = objectId(header.slice(0, separator));
  git(location, ['bundle', 'verify', bundle]);
  git(location, [
    '-c',
    'protocol.file.allow=always',
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    '--no-auto-maintenance',
    '--refmap=',
    '--',
    bundle,
    ref,
  ]);
  return commit;
};
