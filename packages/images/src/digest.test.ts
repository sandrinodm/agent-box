import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestFile, matchesDigest } from './digest.ts';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-digest-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');

const write = (name: string, content: string): string => {
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
};

describe('digestFile', () => {
  it.each([
    ['Darwin', 'darwin', '/usr/bin/shasum', ['-a', '256', '--']],
    ['Linux', 'linux', '/usr/bin/sha256sum', ['--']],
  ] as const)('uses the %s system hash tool with fixed options', (_label, os, binary, flags) => {
    const path = write('pack with spaces', 'template bytes');
    const digest = sha256('template bytes');
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({
      pid: 0,
      output: [],
      stdout: `${digest}  ${path}\n`,
      stderr: '',
      status: 0,
      signal: null,
    });
    try {
      expect(digestFile(path, os)).toBe(digest);
      expect(spawn.mock.calls).toEqual([
        [
          binary,
          [...flags, path],
          {
            cwd: '/',
            env: { PATH: '/usr/bin:/bin', LANG: 'C' },
            encoding: 'utf8',
            maxBuffer: 1024,
            timeout: 120_000,
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        ],
      ]);
    } finally {
      spawn.mockRestore();
    }
  });

  it('returns the SHA-256 of the file as lowercase hex', () => {
    expect(digestFile(write('pack with spaces', 'template bytes'))).toBe(
      'af87c13fd1284f11c7b98712bd965e247b84c534e81aa1c8a15296bf68ee89b7',
    );
    expect(digestFile(write('empty', ''))).toBe(sha256(''));
  });

  it('rejects a directory, a symlink and a missing file', () => {
    const real = write('real', 'content');
    const link = join(directory, 'link');
    symlinkSync(real, link);
    const folder = join(directory, 'folder');
    mkdirSync(folder);
    expect(() => digestFile(folder)).toThrow('Invalid offline template metadata.');
    expect(() => digestFile(link)).toThrow('Invalid offline template metadata.');
    expect(() => digestFile(join(directory, 'missing'))).toThrow(/ENOENT/u);
  });

  it.each([
    ['a timed-out tool', 'ETIMEDOUT', ''],
    ['an overlong result', 'ENOBUFS', ''],
    ['a malformed checksum', undefined, 'not-a-digest  pack\n'],
    ['a truncated record', undefined, sha256('template bytes') + '  pack'],
  ])('rejects %s', (_label, code, stdout) => {
    const result = {
      pid: 1,
      output: [],
      stdout,
      stderr: '',
      status: code ? null : 0,
      signal: null,
    };
    if (code) {
      Object.assign(result, { error: Object.assign(new Error(code), { code }) });
    }

    const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue(result);
    try {
      expect(() => digestFile(write('pack', 'template bytes'), 'linux')).toThrow(
        'Could not calculate the offline template digest.',
      );
    } finally {
      spawn.mockRestore();
    }
  });
});

describe('matchesDigest', () => {
  it('rejects a changed pack during hashing without caching the result', () => {
    const path = write('pack', 'aaaa');
    const replacement = write('replacement', 'bbbb');
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockImplementationOnce(() => {
      renameSync(replacement, path);
      return {
        pid: 1,
        output: [],
        stdout: `${sha256('aaaa')}  ${path}\n`,
        stderr: '',
        status: 0,
        signal: null,
      };
    });
    try {
      expect(matchesDigest(path, sha256('aaaa'))).toBe(false);
    } finally {
      spawn.mockRestore();
    }

    expect(matchesDigest(path, sha256('bbbb'))).toBe(true);
  });

  it('accepts the recorded digest and rejects any other', () => {
    const path = write('pack', 'one');
    expect(matchesDigest(path, sha256('one'))).toBe(true);
    expect(matchesDigest(path, sha256('two'))).toBe(false);
    expect(matchesDigest(path, 'not a digest')).toBe(false);
  });

  it('recomputes the hash when a same-size file replaces the image', () => {
    const path = write('pack', 'aaaa');
    expect(matchesDigest(path, sha256('aaaa'))).toBe(true);
    expect(matchesDigest(path, sha256('aaaa'))).toBe(true);

    const replacement = write('replacement', 'bbbb');
    renameSync(replacement, path);
    expect(matchesDigest(path, sha256('aaaa'))).toBe(false);
    expect(matchesDigest(path, sha256('bbbb'))).toBe(true);
  });

  it('recomputes the hash when the file is rewritten in place', () => {
    const path = write('pack', 'aaaa');
    expect(matchesDigest(path, sha256('aaaa'))).toBe(true);
    writeFileSync(path, 'cccc');
    expect(matchesDigest(path, sha256('aaaa'))).toBe(false);
    expect(matchesDigest(path, sha256('cccc'))).toBe(true);
  });

  it('refuses to vouch for a path that is not a regular file', () => {
    const real = write('real', 'content');
    const link = join(directory, 'link');
    symlinkSync(real, link);
    expect(() => matchesDigest(link, sha256('content'))).toThrow(
      'Invalid offline template metadata.',
    );
  });

  it('does not reuse a cached digest for a different path with the same content', () => {
    const first = write('first', 'same');
    const second = write('second', 'same');
    expect(matchesDigest(first, sha256('same'))).toBe(true);
    expect(matchesDigest(second, sha256('other'))).toBe(false);
    expect(matchesDigest(second, sha256('same'))).toBe(true);
  });
});
