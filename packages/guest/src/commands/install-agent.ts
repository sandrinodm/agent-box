import type { SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import type { Hash } from 'node:crypto';

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ArchiveHash, InstallAgentPayload, NpmNativeTarball } from '../types.ts';

import { verifyGuestElf } from '../elf.ts';
import { isRecord, parseJson } from '../json.ts';
import { validateDirectoryTarballManifest } from '../tar-manifest.ts';
import {
  DEFAULT_UMASK,
  PUBLIC_EXECUTABLE_MODE,
  assertExecutableFile,
  assertNonEmptyRegularFile,
  assertPathAbsent,
  installExecutableAtomically,
  moveDirectory,
} from './install-files.ts';
import { installNpmLock } from './install-npm-lock.ts';

/**
 * Maximum archive download size in bytes (`256 MiB`) enforced by `curl --max-filesize`.
 */
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;

/**
 * Maximum download duration in seconds passed to `curl --max-time`.
 */
const DOWNLOAD_TIMEOUT_SECONDS = '120';

/**
 * Buffer size in bytes used when streaming downloaded archives into cryptographic hashes.
 */
const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * Prefix for the private staging directory created under `tmpdir()` during an install.
 */
const TEMP_DIR_PREFIX = 'abx-install-';

/**
 * Private executable mode assigned to a staged binary before ELF verification.
 */
const STAGED_FILE_MODE = 0o700;

/**
 * Matches a verbose tar listing entry for a regular executable file (`-..x`).
 */
const TAR_EXECUTABLE_ENTRY_PATTERN = /^-..x/u;

/**
 * Splits command stdout lines across Unix or CRLF endings.
 */
const LINE_SPLIT_PATTERN = /\r?\n/u;

/**
 * Downloads, verifies, and installs a pinned agent artifact inside the guest image builder.
 *
 * Verifies archive digests and layouts, or installs an embedded npm lockfile with SRI verification.
 * Throws an `Error` if any download, integrity, layout, or ELF check fails.
 */
export function installAgentInGuest(payload: InstallAgentPayload): void {
  const workDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
  try {
    switch (payload.kind) {
      case 'npm-lock':
        installNpmLock(payload, workDir);
        break;
      case 'tarball':
        installSingleBinaryTarball(payload, workDir);
        break;
      case 'npm-tarball':
        installNpmTarball(payload, workDir);
        break;
      case 'directory-tarball':
        installDirectoryTarball(payload, workDir);
        break;
      default:
        assertNever(payload);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Installs a single reviewed executable extracted from a checksum-pinned `.tar.gz` archive.
 */
function installSingleBinaryTarball(
  payload: Extract<InstallAgentPayload, { readonly kind: 'tarball' }>,
  workDir: string,
): void {
  const archivePath = join(workDir, 'archive');
  downloadFile(payload.url, archivePath);
  verifyHexDigest(archivePath, payload.hash, payload.digest);
  const manifest = runCapture('tar', ['-tvzf', archivePath, '--', payload.member]);
  const lines = manifest.split(LINE_SPLIT_PATTERN).filter((line) => line !== '');
  const entry = lines[0];
  if (lines.length !== 1 || entry === undefined || !TAR_EXECUTABLE_ENTRY_PATTERN.test(entry)) {
    throw new Error(`Archive member ${payload.member} is not a single executable file`);
  }

  const stagedPath = join(workDir, 'executable');
  extractTarMemberToFile(archivePath, payload.member, stagedPath);
  verifyGuestElf(stagedPath, payload.guestArch);
  installExecutableAtomically(stagedPath, payload.executable);
}

/**
 * Installs an SRI-verified npm tarball globally, or stages it alongside a reviewed native package.
 */
function installNpmTarball(
  payload: Extract<InstallAgentPayload, { readonly kind: 'npm-tarball' }>,
  workDir: string,
): void {
  const parentPath = join(workDir, 'parent.tgz');
  downloadFile(payload.url, parentPath);
  verifySriIntegrity(parentPath, payload.integrity, 'parent.tgz');
  if (payload.native === undefined) {
    assertNoOptionalDependencies(parentPath);
    runCapture('npm', [
      'install',
      '--global',
      '--no-fund',
      '--no-audit',
      `--registry=https://${payload.registry}`,
      '--',
      parentPath,
    ]);
    return;
  }

  installNpmWithNative(parentPath, payload.native, workDir);
}

/**
 * Rejects an npm tarball declaring `optionalDependencies` when no reviewed native package was
 * provided alongside it.
 */
function assertNoOptionalDependencies(parentArchivePath: string): void {
  const manifestText = runCapture('tar', [
    '-xzOf',
    parentArchivePath,
    '--',
    'package/package.json',
  ]);
  const manifest = parseJson(manifestText);
  if (!isRecord(manifest)) {
    throw new Error('Invalid package/package.json manifest in npm tarball');
  }

  const optionalDeps = manifest.optionalDependencies;
  if (
    optionalDeps !== undefined &&
    optionalDeps !== null &&
    typeof optionalDeps === 'object' &&
    Object.keys(optionalDeps).length > 0
  ) {
    throw new Error('Missing reviewed npm optional package');
  }
}

/**
 * Stages an SRI-verified parent npm tarball together with its reviewed native sub-package and
 * symlinks the verified launcher into place.
 */
function installNpmWithNative(parentPath: string, native: NpmNativeTarball, workDir: string): void {
  const nativeArchivePath = join(workDir, 'native.tgz');
  downloadFile(native.url, nativeArchivePath);
  verifySriIntegrity(nativeArchivePath, native.integrity, 'native.tgz');
  const previousUmask = process.umask(DEFAULT_UMASK);
  try {
    runCapture('tar', [
      '-xzf',
      parentPath,
      '--no-same-owner',
      '--no-same-permissions',
      '-C',
      workDir,
    ]);
    const packageDir = join(workDir, 'package');
    const nativeDir = join(packageDir, 'node_modules', native.packageName);
    mkdirSync(nativeDir, { recursive: true });
    runCapture('tar', [
      '-xzf',
      nativeArchivePath,
      '--strip-components=1',
      '--no-same-owner',
      '--no-same-permissions',
      '-C',
      nativeDir,
    ]);
    verifyGuestElf(join(nativeDir, native.executable), native.guestArch);
    runCapture('npm', ['--prefix', packageDir, '--offline', '--if-present', 'run', 'postinstall']);
    assertExecutableFile(join(packageDir, native.launcher), false);
    assertPathAbsent(native.target);
    mkdirSync(dirname(native.target), { recursive: true, mode: PUBLIC_EXECUTABLE_MODE });
    moveDirectory(packageDir, native.target);
    symlinkSync(join(native.target, native.launcher), native.symlink);
  } finally {
    process.umask(previousUmask);
  }
}

/**
 * Validates and installs a self-contained directory tarball containing a bundled `node` ELF binary
 * and reviewed support files.
 */
function installDirectoryTarball(
  payload: Extract<InstallAgentPayload, { readonly kind: 'directory-tarball' }>,
  workDir: string,
): void {
  const archivePath = join(workDir, 'archive');
  downloadFile(payload.url, archivePath);
  verifyHexDigest(archivePath, payload.hash, payload.digest);
  const previousUmask = process.umask(DEFAULT_UMASK);
  try {
    const manifest = runCapture(
      'tar',
      [
        '--list',
        '--verbose',
        '--numeric-owner',
        '--full-time',
        '--quoting-style=escape',
        '-zf',
        archivePath,
      ],
      { ...process.env, LC_ALL: 'C' },
    );
    validateDirectoryTarballManifest(manifest, payload.root);
    assertPathAbsent(payload.target);
    assertPathAbsent(payload.executable);
    const stagedDir = join(workDir, 'staged');
    mkdirSync(stagedDir);
    runCapture('tar', [
      '--extract',
      '--gzip',
      `--file=${archivePath}`,
      '--strip-components=1',
      '--no-same-owner',
      '--no-same-permissions',
      `--directory=${stagedDir}`,
    ]);
    assertExecutableFile(join(stagedDir, payload.launcher), true);
    verifyGuestElf(join(stagedDir, 'node'), payload.guestArch);
    for (const member of payload.requiredFiles) {
      assertNonEmptyRegularFile(join(stagedDir, member));
    }

    mkdirSync(dirname(payload.target), { recursive: true, mode: PUBLIC_EXECUTABLE_MODE });
    moveDirectory(stagedDir, payload.target);
    symlinkSync(join(payload.target, payload.launcher), payload.executable);
  } finally {
    process.umask(previousUmask);
  }
}

/**
 * Downloads `url` into `destination` over HTTPS with strict timeout and file-size bounds.
 */
function downloadFile(url: string, destination: string): void {
  runCapture('curl', [
    '-fSs',
    '--proto',
    '=https',
    '--max-time',
    DOWNLOAD_TIMEOUT_SECONDS,
    '--max-filesize',
    String(MAX_TARBALL_BYTES),
    '--output',
    destination,
    '--',
    url,
  ]);
}

/**
 * Streams `filePath` into a Node crypto `Hash` instance without loading the full archive in memory.
 */
function hashFile(filePath: string, algorithm: ArchiveHash): Hash {
  const hash = createHash(algorithm);
  const fd = openSync(filePath, constants.O_RDONLY);
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (
      let bytesRead = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
      bytesRead > 0;
      bytesRead = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null)
    ) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }

  return hash;
}

/**
 * Verifies the lowercase hex digest of `filePath` matches `expectedDigest`.
 */
function verifyHexDigest(filePath: string, algorithm: ArchiveHash, expectedDigest: string): void {
  if (hashFile(filePath, algorithm).digest('hex') !== expectedDigest.toLowerCase()) {
    throw new Error(`Archive ${algorithm} digest mismatch`);
  }
}

/**
 * Verifies the `sha512-<base64>` SRI string of an npm tarball and throws with `label` on mismatch.
 */
function verifySriIntegrity(filePath: string, expectedIntegrity: string, label: string): void {
  const actual = `sha512-${hashFile(filePath, 'sha512').digest('base64')}`;
  if (actual !== expectedIntegrity) {
    throw new Error(`npm integrity mismatch: ${label}`);
  }
}

/**
 * Extracts a single named archive member directly to a private `0700` file descriptor.
 */
function extractTarMemberToFile(archivePath: string, member: string, destination: string): void {
  const fd = openSync(
    destination,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    STAGED_FILE_MODE,
  );
  try {
    fchmodSync(fd, STAGED_FILE_MODE);
    const result = spawnSync('tar', ['-xzOf', archivePath, '--', member], {
      stdio: ['ignore', fd, 'pipe'],
      encoding: 'utf8',
    });
    if (result.error !== undefined) {
      throw new Error(`Failed to execute tar: ${result.error.message}`);
    }

    if (result.status !== 0) {
      const detail = result.stderr.trim();
      throw new Error(detail !== '' ? detail : `tar exited with status ${result.status}`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Runs a subprocess capturing UTF-8 stdout and throwing with stderr context on non-zero exit.
 */
function runCapture(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): string {
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    maxBuffer: MAX_TARBALL_BYTES,
  };
  if (env !== undefined) {
    options.env = env;
  }

  const result = spawnSync(command, args, options);
  if (result.error !== undefined) {
    throw new Error(`Failed to execute ${command}: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = result.stderr.trim();
    throw new Error(detail !== '' ? detail : `${command} exited with status ${result.status}`);
  }

  return result.stdout;
}

/**
 * Exhaustiveness guard for discriminated `InstallAgentPayload` switches.
 */
function assertNever(value: never): never {
  throw new Error(`Unsupported install kind: ${String(value)}`);
}
