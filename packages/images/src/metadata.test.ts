import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { IMAGE_DIGEST, IMAGE_NAME, publishMetadata, readMetadata } from './metadata.ts';

const DIGEST = 'a'.repeat(64);
const VALID = { version: 1 as const, directory: 'template-Ab1234', digest: DIGEST, selection: '' };
const INVALID = 'Invalid offline template metadata.';
const OVERSIZED_BYTES = 4 * 1024 + 1;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-metadata-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const writeCurrent = (content: string): void => {
  writeFileSync(join(directory, 'current.json'), content);
};

describe('IMAGE_NAME and IMAGE_DIGEST', () => {
  it('accept only a six-character template suffix and a lowercase SHA-256', () => {
    expect(IMAGE_NAME.test('template-Ab1234')).toBe(true);
    for (const name of [
      'template-Ab123',
      'template-Ab12345',
      'template-Ab12_4',
      '../template-Ab1234',
      'x-Ab1234',
    ]) {
      expect(IMAGE_NAME.test(name)).toBe(false);
    }

    expect(IMAGE_DIGEST.test(DIGEST)).toBe(true);
    for (const digest of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '']) {
      expect(IMAGE_DIGEST.test(digest)).toBe(false);
    }
  });
});

describe('readMetadata', () => {
  it('returns undefined when no image was ever published', () => {
    expect(readMetadata(directory)).toBeUndefined();
    expect(readMetadata(join(directory, 'missing-directory'))).toBeUndefined();
  });

  it('reads a valid descriptor', () => {
    writeCurrent(JSON.stringify(VALID));
    expect(readMetadata(directory)).toEqual(VALID);
  });

  it('drops fields it does not know', () => {
    writeCurrent(JSON.stringify({ ...VALID, extra: 'ignored' }));
    expect(readMetadata(directory)).toEqual(VALID);
  });

  const v2 = { ...VALID, version: 2, guestArch: 'amd64', artifactDigest: DIGEST };

  it('reads explicit version-two architecture and artifact identity', () => {
    writeCurrent(JSON.stringify(v2));
    expect(readMetadata(directory)).toEqual(v2);
  });

  it.each<readonly [string, unknown]>([
    ['an unsupported version', { ...v2, version: 3 }],
    ['a version-two record without architecture', { ...v2, guestArch: undefined }],
    ['an unrecognized architecture', { ...v2, guestArch: 'x64' }],
    ['a missing artifact digest', { ...v2, artifactDigest: undefined }],
    ['an invalid artifact digest', { ...v2, artifactDigest: 'wrong' }],
    ['an unknown version-two field', { ...v2, unexpected: true }],
    ['a relabelled version-one record', { ...VALID, guestArch: 'amd64' }],
    ['a downgraded version-two record', { ...v2, version: 1 }],
    ['no version', { directory: VALID.directory, digest: DIGEST, selection: '' }],
    ['a traversing directory', { ...VALID, directory: '../template-Ab1234' }],
    ['a malformed directory name', { ...VALID, directory: 'template-Ab123' }],
    ['a non-string directory', { ...VALID, directory: 7 }],
    ['an uppercase digest', { ...VALID, digest: 'A'.repeat(64) }],
    ['a short digest', { ...VALID, digest: 'a'.repeat(63) }],
    ['a non-string digest', { ...VALID, digest: null }],
    ['a missing selection', { version: 1, directory: VALID.directory, digest: DIGEST }],
    ['a non-string selection', { ...VALID, selection: 1 }],
    ['an array', [VALID]],
    ['null', null],
    ['a bare string', 'template-Ab1234'],
  ])('rejects %s as invalid', (_name, value) => {
    writeCurrent(JSON.stringify(value));
    expect(() => readMetadata(directory)).toThrow(INVALID);
  });

  it('rejects text that is not JSON', () => {
    writeCurrent('{"version":1');
    expect(() => readMetadata(directory)).toThrow(INVALID);
  });

  it('rejects a descriptor larger than its bound', () => {
    writeCurrent(JSON.stringify({ ...VALID, selection: 'x'.repeat(OVERSIZED_BYTES) }));
    expect(() => readMetadata(directory)).toThrow(INVALID);
  });

  it('rejects a descriptor that is a symlink or a directory', () => {
    const target = join(directory, 'target.json');
    writeFileSync(target, JSON.stringify(VALID));
    symlinkSync(target, join(directory, 'current.json'));
    expect(() => readMetadata(directory)).toThrow(INVALID);

    const other = mkdtempSync(join(tmpdir(), 'abx-metadata-dir-'));
    try {
      mkdirSync(join(other, 'current.json'));
      expect(() => readMetadata(other)).toThrow(INVALID);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('publishMetadata', () => {
  it('publishes a private descriptor that reads back', () => {
    const staging = mkdtempSync(join(tmpdir(), 'abx-metadata-stage-'));
    try {
      publishMetadata(directory, staging, VALID);
      expect(readMetadata(directory)).toEqual(VALID);
      expect(statSync(join(directory, 'current.json')).mode & 0o777).toBe(0o600);
      expect(() => statSync(join(staging, 'current.json'))).toThrow('ENOENT');
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });

  it('replaces the previous descriptor', () => {
    const staging = mkdtempSync(join(tmpdir(), 'abx-metadata-stage-'));
    try {
      publishMetadata(directory, staging, VALID);
      publishMetadata(directory, staging, { ...VALID, selection: 'claude' });
      expect(readMetadata(directory)?.selection).toBe('claude');
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
});
