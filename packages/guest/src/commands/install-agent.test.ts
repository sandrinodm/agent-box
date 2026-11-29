import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { GUEST_CLI_PATH, guestCommand } from '../command.ts';
import piLock from '../npm-lock/pi-1.7.0/package-lock.json' with { type: 'json' };
import piManifest from '../npm-lock/pi-1.7.0/package.json' with { type: 'json' };
import { runGuestCommand } from '../testing.ts';
import { installAgentInGuest } from './install-agent.ts';

const ELF_SAMPLE_BYTES = 64;
const ELF_TYPE_DYN = 3;
const ELF_MACHINE_AMD64 = 62;
const ELF_MACHINE_ARM64 = 183;

let directory: string;
let archive: string;
let target: string;
let originalPath: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-guest-installer-'));
  archive = join(directory, 'sample.tgz');
  target = join(directory, 'installed');
  originalPath = process.env.PATH;
  writeFileSync(
    join(directory, 'curl'),
    [
      '#!/bin/sh',
      'while [ "$1" != --output ]; do shift; done',
      'test "$3" = -- && cp "$4" "$2"',
    ].join('\n'),
    { mode: 0o755 },
  );
  process.env.PATH = `${directory}:${originalPath ?? '/usr/bin:/bin'}`;
});

afterEach(() => {
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }

  rmSync(directory, { recursive: true, force: true });
});

function createElfBuffer(machine: number): Buffer {
  const header = Buffer.alloc(ELF_SAMPLE_BYTES);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(ELF_TYPE_DYN, 16);
  header.writeUInt16LE(machine, 18);
  return header;
}

function createSingleBinaryArchive(machine: number): void {
  writeFileSync(join(directory, 'agent'), createElfBuffer(machine), { mode: 0o755 });
  execFileSync('tar', ['-czf', archive, '-C', directory, 'agent'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
}

function createTarball(archivePath: string, sourceRoot: string, member: string): void {
  execFileSync('tar', ['-czf', archivePath, '-C', sourceRoot, member], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
}

function sha512Sri(filePath: string): string {
  return `sha512-${createHash('sha512').update(readFileSync(filePath)).digest('base64')}`;
}

describe('installAgentInGuest', () => {
  it.each([
    ['amd64', ELF_MACHINE_AMD64, 'sha512'],
    ['arm64', ELF_MACHINE_ARM64, 'sha256'],
  ] as const)('installs a matching %s single-binary tarball', (guestArch, machine, hash) => {
    createSingleBinaryArchive(machine);
    const digest = createHash(hash).update(readFileSync(archive)).digest('hex');
    installAgentInGuest({
      kind: 'tarball',
      url: archive,
      hash,
      digest,
      member: 'agent',
      executable: target,
      guestArch,
    });
    expect(readFileSync(target)).toEqual(readFileSync(join(directory, 'agent')));
  });

  it.each([
    ['digest', 'digest mismatch'],
    ['member', 'missing'],
    ['architecture', 'Unexpected ELF architecture'],
  ] as const)('rejects a wrong %s before installing a tarball', (fault, expectedError) => {
    createSingleBinaryArchive(ELF_MACHINE_AMD64);
    const expected = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const digest = fault === 'digest' ? '0'.repeat(64) : expected;
    const member = fault === 'member' ? 'missing' : 'agent';
    const guestArch = fault === 'architecture' ? 'arm64' : 'amd64';
    expect(() =>
      installAgentInGuest({
        kind: 'tarball',
        url: archive,
        hash: 'sha256',
        digest,
        member,
        executable: target,
        guestArch,
      }),
    ).toThrow(expectedError);
    expect(existsSync(target)).toBe(false);
  });

  it.each(['parent', 'native'] as const)(
    'rejects incorrect %s npm integrity before invoking npm',
    (fault) => {
      createSingleBinaryArchive(ELF_MACHINE_AMD64);
      writeFileSync(join(directory, 'npm'), `#!/bin/sh\ntouch "${target}"\n`, { mode: 0o755 });
      const sri = sha512Sri(archive);
      expect(() =>
        installAgentInGuest({
          kind: 'npm-tarball',
          url: archive,
          integrity: fault === 'parent' ? 'incorrect' : sri,
          registry: 'registry.npmjs.org',
          native: {
            url: archive,
            integrity: fault === 'native' ? 'incorrect' : sri,
            packageName: 'native-pkg',
            executable: 'bin/agent',
            guestArch: 'amd64',
            launcher: 'bin/cli.js',
            target: join(directory, 'pkg-target'),
            symlink: join(directory, 'pkg-link'),
          },
        }),
      ).toThrow(`npm integrity mismatch: ${fault}.tgz`);
      expect(existsSync(target)).toBe(false);
    },
  );

  it('requires a reviewed optional package before npm can resolve native code', () => {
    const stageRoot = join(directory, 'npm-opt');
    mkdirSync(join(stageRoot, 'package'), { recursive: true });
    writeFileSync(
      join(stageRoot, 'package/package.json'),
      JSON.stringify({
        optionalDependencies: { 'fixture-linux-x64': '1.0.0' },
      }),
    );
    createTarball(archive, stageRoot, 'package');
    writeFileSync(join(directory, 'npm'), `#!/bin/sh\ntouch "${target}"\n`, { mode: 0o755 });
    expect(() =>
      installAgentInGuest({
        kind: 'npm-tarball',
        url: archive,
        integrity: sha512Sri(archive),
        registry: 'registry.npmjs.org',
      }),
    ).toThrow('Missing reviewed npm optional package');
    expect(existsSync(target)).toBe(false);
  });

  it('installs an npm tarball paired with a reviewed native package', () => {
    const parentStage = join(directory, 'parent-stage');
    mkdirSync(join(parentStage, 'package/bin'), { recursive: true });
    writeFileSync(join(parentStage, 'package/package.json'), JSON.stringify({ name: 'fixture' }));
    writeFileSync(join(parentStage, 'package/bin/cli.js'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const parentArchive = join(directory, 'parent.tgz');
    createTarball(parentArchive, parentStage, 'package');

    const nativeStage = join(directory, 'native-stage');
    mkdirSync(join(nativeStage, 'package/bin'), { recursive: true });
    writeFileSync(join(nativeStage, 'package/bin/native-bin'), createElfBuffer(ELF_MACHINE_ARM64), {
      mode: 0o755,
    });
    const nativeArchive = join(directory, 'native.tgz');
    createTarball(nativeArchive, nativeStage, 'package');

    const npmLog = join(directory, 'npm.log');
    writeFileSync(join(directory, 'npm'), `#!/bin/sh\nprintf '%s\\n' "$*" > "${npmLog}"\n`, {
      mode: 0o755,
    });

    const installTarget = join(directory, 'opt/fixture');
    const installSymlink = join(directory, 'bin-fixture');
    installAgentInGuest({
      kind: 'npm-tarball',
      url: parentArchive,
      integrity: sha512Sri(parentArchive),
      registry: 'registry.npmjs.org',
      native: {
        url: nativeArchive,
        integrity: sha512Sri(nativeArchive),
        packageName: '@scope/native-arm64',
        executable: 'bin/native-bin',
        guestArch: 'arm64',
        launcher: 'bin/cli.js',
        target: installTarget,
        symlink: installSymlink,
      },
    });

    expect(lstatSync(installSymlink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(installSymlink)).toBe(join(installTarget, 'bin/cli.js'));
    expect(existsSync(join(installTarget, 'node_modules/@scope/native-arm64/bin/native-bin'))).toBe(
      true,
    );
    expect(readFileSync(npmLog, 'utf8')).toContain('--offline --if-present run postinstall');
  });

  it('installs a verified directory tarball when GNU tar manifest passes validation', () => {
    const bundleStage = join(directory, 'dir-stage');
    mkdirSync(join(bundleStage, 'bundle/bin'), { recursive: true });
    writeFileSync(join(bundleStage, 'bundle/node'), createElfBuffer(ELF_MACHINE_AMD64), {
      mode: 0o755,
    });
    writeFileSync(join(bundleStage, 'bundle/bin/launch'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bundleStage, 'bundle/app.js'), 'console.log("ok");\n', { mode: 0o644 });
    const bundleArchive = join(directory, 'bundle.tgz');
    createTarball(bundleArchive, bundleStage, 'bundle');

    const realTar = '/usr/bin/tar';
    const gnuManifest = [
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/',
      '-rwxr-xr-x 0/0 64 2026-01-01 00:00:00 bundle/node',
      'drwxr-xr-x 0/0 0 2026-01-01 00:00:00 bundle/bin/',
      '-rwxr-xr-x 0/0 17 2026-01-01 00:00:00 bundle/bin/launch',
      '-rw-r--r-- 0/0 19 2026-01-01 00:00:00 bundle/app.js',
    ].join('\n');
    writeFileSync(
      join(directory, 'tar'),
      [
        '#!/bin/sh',
        'if [ "$1" = "--list" ]; then',
        `  cat <<'EOF'\n${gnuManifest}\nEOF`,
        '  exit 0',
        'fi',
        `exec ${realTar} "$@"`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const installTarget = join(directory, 'opt/bundle');
    const installExecutable = join(directory, 'bundle-bin');
    const digest = createHash('sha256').update(readFileSync(bundleArchive)).digest('hex');
    installAgentInGuest({
      kind: 'directory-tarball',
      url: bundleArchive,
      hash: 'sha256',
      digest,
      root: 'bundle',
      launcher: 'bin/launch',
      target: installTarget,
      executable: installExecutable,
      guestArch: 'amd64',
      requiredFiles: ['app.js'],
    });

    expect(lstatSync(installExecutable).isSymbolicLink()).toBe(true);
    expect(readlinkSync(installExecutable)).toBe(join(installTarget, 'bin/launch'));
    expect(readFileSync(join(installTarget, 'app.js'), 'utf8')).toBe('console.log("ok");\n');
  });
});

describe('locked npm guest installs', () => {
  const registryHost = 'registry.npmjs.org';
  const launcher = 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
  const sriPattern = /^sha512-[A-Za-z0-9+/]{86}==$/u;

  it('pins every Pi dependency to an npm registry tarball with SHA-512 integrity', () => {
    expect(piLock.lockfileVersion).toBe(3);
    expect(piManifest.dependencies['@earendil-works/pi-coding-agent']).toBe('1.7.0');
    for (const [name, entry] of Object.entries(piLock.packages)) {
      if (name === '') {
        continue;
      }

      expect({
        name,
        origin: 'resolved' in entry && new URL(entry.resolved).origin,
        integrity: 'integrity' in entry && entry.integrity,
      }).toEqual({
        name,
        origin: 'https://' + registryHost,
        integrity: expect.stringMatching(sriPattern),
      });
    }
  });

  it('installs the bundled Pi lock with isolated npm settings and publishes its launcher', () => {
    const { command, env, executable } = lockedGuestInstall();
    const result = runGuestCommand(command, { env });
    expect(result).toEqual({ status: 0, stderr: '', stdout: '' });
    expect(readFileSync(join(directory, 'npm-args'), 'utf8').trimEnd().split('\n')).toEqual([
      'ci',
      '--registry=https://' + registryHost,
      '--strict-ssl',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--globalconfig=/dev/null',
    ]);
    expect(readFileSync(join(target, 'package.json'), 'utf8')).toBe(JSON.stringify(piManifest));
    expect(readFileSync(join(target, 'package-lock.json'), 'utf8')).toBe(JSON.stringify(piLock));
    expect(readlinkSync(executable)).toBe(join(target, launcher));
    expect(lstatSync(join(target, launcher)).mode & 0o777).toBe(0o755);
  });

  it('redacts npm output and leaves the launcher and install path absent when npm fails', () => {
    const { command, env, executable } = lockedGuestInstall();
    writeFileSync(join(directory, 'fail-npm'), '');
    const result = runGuestCommand(command, { env });
    expect(result).toEqual({ status: 1, stderr: 'Locked npm install failed (17)\n', stdout: '' });
    expect(existsSync(target)).toBe(false);
    expect(existsSync(executable)).toBe(false);
  });

  it('rejects unknown profiles before calling npm', () => {
    const { env, executable } = lockedGuestInstall();
    const result = runGuestCommand(
      [
        'node',
        GUEST_CLI_PATH,
        'install-agent',
        JSON.stringify({ kind: 'npm-lock', profile: 'unreviewed', target, executable }),
      ],
      { env },
    );
    expect(result).toEqual({ status: 1, stderr: 'Invalid value for profile\n', stdout: '' });
    expect(existsSync(join(directory, 'npm-args'))).toBe(false);
  });
});

function lockedGuestInstall() {
  const npm = join(directory, 'npm');
  copyFileSync(new URL('./npm-lock.fixture', import.meta.url), npm);
  chmodSync(npm, 0o755);
  const executable = join(directory, 'pi');
  const command = guestCommand(
    'install-agent',
    { kind: 'npm-lock', profile: 'pi-1.7.0', target, executable },
    { timeout: '5s' },
  );
  const env = {
    PATH: `${directory}:/usr/bin:/bin`,
    TMPDIR: directory,
    NPM_CONFIG_REGISTRY: 'https://unreviewed.test',
  };
  return { command, env, executable };
}
