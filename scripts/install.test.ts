import type { Server } from 'node:http';

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';

/**
 * The installer under test, run with the system POSIX shell exactly as `curl | sh` would.
 */
const SCRIPT = join(import.meta.dirname, 'install.sh');

/**
 * Release the fake `/latest` redirect points at.
 */
const LATEST = '0.0.1-test';

/**
 * A published release whose binary reports a different version than its tag.
 */
const MISLABELED = '0.0.2-test';

/**
 * Release archive platform suffix the installer must choose on this host.
 */
const TARGET = hostTarget();

/**
 * Fake release files served under `/download/v<version>/`, keyed by URL path.
 */
const files = new Map<string, Buffer>();

let root: string;
let server: Server;
let releases: string;
let installDir: string;

/**
 * Result of one installer run.
 */
type Run = { readonly status: number | null; readonly stdout: string; readonly stderr: string };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'abx-install-'));
  publish(LATEST, `abx ${LATEST}`);
  publish(MISLABELED, 'abx 9.9.9');
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/latest') {
      response.writeHead(302, { Location: `/tag/v${LATEST}` }).end();
      return;
    }

    if (path.startsWith('/tag/')) {
      response.writeHead(200).end('release page');
      return;
    }

    const body = files.get(path);
    response.writeHead(body ? 200 : 404).end(body ?? 'not found');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The fake release server has no TCP address.');
  }

  releases = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  installDir = mkdtempSync(join(root, 'bin-'));
  rmSync(installDir, { recursive: true });
  publish(LATEST, `abx ${LATEST}`);
});

describe.skipIf(TARGET === undefined)('scripts/install.sh', () => {
  it('installs the latest release, verified and executable, without leftovers', async () => {
    const result = await install({});
    expect(result).toMatchObject({ status: 0 });
    expect(result.stderr).toContain(`installed abx ${LATEST}`);
    expect(result.stderr).toContain('checksum verified');
    expect(readdirSync(installDir)).toEqual(['abx']);
    expect(statSync(join(installDir, 'abx')).mode & 0o777).toBe(0o755);
    expect(spawnSync(join(installDir, 'abx'), ['--version'], { encoding: 'utf8' }).stdout).toBe(
      `abx ${LATEST}\n`,
    );
  });

  it('runs from standard input like curl | sh and replaces an existing install', async () => {
    mkdirSync(installDir);
    writeFileSync(join(installDir, 'abx'), 'old');
    const result = await install({ ABX_VERSION: `v${LATEST}` }, readFileSync(SCRIPT));
    expect(result).toMatchObject({ status: 0 });
    expect(readFileSync(join(installDir, 'abx'), 'utf8')).toContain(`abx ${LATEST}`);
    expect(readdirSync(installDir)).toEqual(['abx']);
  });

  it('refuses an archive that does not match SHA256SUMS', async () => {
    files.set(
      `/download/v${LATEST}/SHA256SUMS`,
      Buffer.from(`${'0'.repeat(64)}  ${archive(LATEST)}\n`),
    );
    const result = await install({});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`checksum mismatch for ${archive(LATEST)}`);
    expect(existsSync(installDir)).toBe(false);
  });

  it('refuses a binary that reports a different version', async () => {
    const result = await install({ ABX_VERSION: MISLABELED });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`reports 'abx 9.9.9', expected 'abx ${MISLABELED}'`);
    expect(existsSync(installDir)).toBe(false);
  });

  it('reports an unpublished version', async () => {
    const result = await install({ ABX_VERSION: '9.9.9' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is 9.9.9 a published release?');
  });

  it('rejects unsafe versions and releases URLs before downloading', async () => {
    const version = await install({ ABX_VERSION: '1.0;touch pwned' });
    expect(version.status).toBe(1);
    expect(version.stderr).toContain('invalid version');
    const url = await install({ ABX_RELEASES_URL: 'file:///etc' });
    expect(url.status).toBe(1);
    expect(url.stderr).toContain('must be an http(s) URL');
  });

  it('fails closed when build provenance cannot be verified', async () => {
    const result = await install({ ABX_VERIFY_ATTESTATION: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/requires the GitHub CLI|attestation did not verify/u);
    expect(existsSync(installDir)).toBe(false);
  });

  it('needs an install directory when HOME is unset', async () => {
    const result = await install({ ABX_INSTALL_DIR: '', HOME: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('HOME is not set');
  });
});

/**
 * Package a fake `abx` that prints `output` for `--version`, and publish it with SHA256SUMS.
 */
function publish(version: string, output: string): void {
  if (TARGET === undefined) {
    return;
  }

  const stage = join(root, `stage-${version}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  writeFileSync(join(stage, 'abx'), `#!/bin/sh\necho '${output}'\n`);
  chmodSync(join(stage, 'abx'), 0o755);
  writeFileSync(join(stage, 'LICENSE'), 'fixture\n');
  const tarball = join(root, archive(version));
  const packed = spawnSync('tar', ['-czf', tarball, '-C', stage, 'abx', 'LICENSE']);
  if (packed.status !== 0) {
    throw new Error(`tar failed: ${String(packed.stderr)}`);
  }

  const bytes = readFileSync(tarball);
  const sum = createHash('sha256').update(bytes).digest('hex');
  files.set(`/download/v${version}/${archive(version)}`, bytes);
  files.set(`/download/v${version}/SHA256SUMS`, Buffer.from(`${sum}  ${archive(version)}\n`));
}

/**
 * Release archive name for a version on this host.
 */
function archive(version: string): string {
  return `abx-${version.replaceAll('+', '_')}-${TARGET ?? 'unsupported'}.tar.gz`;
}

/**
 * Run the installer against the fake release server. Asynchronous so the server keeps serving.
 */
function install(env: Readonly<Record<string, string>>, stdin?: Buffer): Promise<Run> {
  const child = spawn('/bin/sh', stdin ? ['-s'] : [SCRIPT], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(root, 'home'),
      ABX_RELEASES_URL: releases,
      ABX_INSTALL_DIR: installDir,
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(stdin);
  return new Promise((resolve) => {
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * The archive suffix for this host, or undefined where no release build exists.
 */
function hostTarget(): string | undefined {
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return 'darwin-arm64';
  }

  if (process.platform === 'linux' && process.arch === 'x64') {
    return 'linux-x86_64-gnu';
  }

  if (process.platform === 'linux' && process.arch === 'arm64') {
    return 'linux-arm64-gnu';
  }

  return undefined;
}
