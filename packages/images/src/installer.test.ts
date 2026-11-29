import { runGuestCommand } from '@agent-box/guest/testing';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { InstalledAgent } from './installer.ts';

import { installerArgs } from './installer.ts';

let directory: string;
let archive: string;
let target: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-installer-'));
  archive = join(directory, 'sample.tgz');
  target = join(directory, 'installed');
  symlinkSync(process.execPath, join(directory, 'node'));
  // Substitute only the transport. Exercise the builder's actual hash, tar, and ELF checks.
  writeFileSync(
    join(directory, 'curl'),
    [
      '#!/bin/sh',
      'while [ "$1" != --output ]; do shift; done',
      'test "$3" = -- && cp "$4" "$2"',
    ].join('\n'),
    { mode: 0o755 },
  );
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function fixture(machine: number): void {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(machine, 18);
  writeFileSync(join(directory, 'agent'), header, { mode: 0o755 });
  execFileSync('tar', ['-czf', archive, '-C', directory, 'agent'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
}

function install(agent: InstalledAgent) {
  return runGuestCommand(installerArgs(agent), {
    env: { PATH: directory + ':/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: directory },
  });
}

describe('pinned guest installers', () => {
  it.each([
    ['amd64', 62, 'sha512'],
    ['arm64', 183, 'sha256'],
  ] as const)('installs a matching %s executable', (arch, machine, algorithm) => {
    fixture(machine);
    const digest = createHash(algorithm).update(readFileSync(archive)).digest('hex');
    const result = install({
      command: 'sample',
      guestArch: arch,
      executable: target,
      source: {
        kind: 'tarball',
        version: '1.0.0',
        host: 'example.test',
        url: archive,
        hash: algorithm,
        digest,
        member: 'agent',
      },
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readFileSync(target)).toEqual(readFileSync(join(directory, 'agent')));
  });

  it.each(['digest', 'member', 'architecture'] as const)(
    'rejects a wrong %s before installation',
    (fault) => {
      fixture(62);
      const expected = createHash('sha256').update(readFileSync(archive)).digest('hex');
      const digest = fault === 'digest' ? '0'.repeat(64) : expected;
      const member = fault === 'member' ? 'missing' : 'agent';
      const arch = fault === 'architecture' ? 'arm64' : 'amd64';
      const result = install({
        command: 'sample',
        guestArch: arch,
        executable: target,
        source: {
          kind: 'tarball',
          version: '1.0.0',
          host: 'example.test',
          url: archive,
          hash: 'sha256',
          digest,
          member,
        },
      });
      expect(result.status).not.toBe(0);
      expect(existsSync(target)).toBe(false);
    },
  );

  it.each(['parent', 'native'])(
    'rejects incorrect %s npm integrity before invoking npm',
    (fault) => {
      fixture(62);
      writeFileSync(join(directory, 'npm'), '#!/bin/sh\ntouch "' + target + '"\n', { mode: 0o755 });
      const sri = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
      const result = install({
        command: 'sample',
        guestArch: 'amd64',
        executable: target,
        source: {
          kind: 'npm',
          version: '1.0.0',
          packageName: 'fixture-agent',
          tarball: {
            url: archive,
            integrity: fault === 'parent' ? 'incorrect' : sri,
            native: {
              packageName: 'fixture-agent-linux-x64',
              url: archive,
              integrity: fault === 'native' ? 'incorrect' : sri,
              executable: 'agent',
              launcher: 'bin/agent',
            },
          },
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('npm integrity mismatch: ' + fault + '.tgz');
      expect(existsSync(target)).toBe(false);
    },
  );

  it('requires a reviewed optional package before npm can resolve native code', () => {
    mkdirSync(join(directory, 'package'));
    writeFileSync(
      join(directory, 'package/package.json'),
      JSON.stringify({
        optionalDependencies: { 'fixture-linux-x64': '1.0.0' },
      }),
    );
    execFileSync('tar', ['-czf', archive, '-C', directory, 'package/package.json']);
    writeFileSync(join(directory, 'npm'), '#!/bin/sh\ntouch "' + target + '"\n', { mode: 0o755 });
    const sri = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
    const result = install({
      command: 'sample',
      guestArch: 'amd64',
      executable: target,
      source: {
        kind: 'npm',
        version: '1.0.0',
        packageName: 'fixture-agent',
        tarball: { url: archive, integrity: sri },
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Missing reviewed npm optional package');
    expect(existsSync(target)).toBe(false);
  });
});
