import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  checkUnchanged,
  guestHome,
  isOwnedFile,
  ownedDirectory,
  readOwnedBytes,
  readOwnedFile,
  removeFileDurable,
  replaceFile,
} from './files.ts';

const MODE_BITS = 0o777;
const LIMIT_BYTES = 16;
const INVALID_UTF8 = Buffer.from([0xff, 0xfe, 0xfd]);
const BINARY_BYTES = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x7f]);
const STAGING_PREFIX = '.staged-';

let home: string;
let savedHomeEnv: string | undefined;

beforeEach(() => {
  savedHomeEnv = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'abx-guest-files-'));
  process.env.HOME = home;
});

afterEach(() => {
  if (savedHomeEnv === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = savedHomeEnv;
  }

  rmSync(home, { recursive: true, force: true });
});

describe('guestHome', () => {
  it('accepts an owned home directory from $HOME or explicit argument', () => {
    chmodSync(home, 0o755);
    expect(guestHome()).toBe(home);
    expect(guestHome(home)).toBe(home);
  });

  it('rejects missing, relative, or group-or-world-writable home directories', () => {
    delete process.env.HOME;
    expect(() => guestHome()).toThrow(/absolute path/);
    expect(() => guestHome('relative/path')).toThrow(/absolute path/);

    chmodSync(home, 0o777);
    expect(() => guestHome(home)).toThrow(/not privately owned/);

    chmodSync(home, 0o775);
    expect(() => guestHome(home)).toThrow(/not privately owned/);
  });
});

describe('ownedDirectory', () => {
  it('creates a private directory, enforces forbidden bits, and tightens on request', () => {
    const store = join(home, 'store');
    expect(ownedDirectory(store, { create: true, forbidden: 0o077 })).toBe(store);
    expect(statSync(store).mode & MODE_BITS).toBe(0o700);

    chmodSync(store, 0o755);
    expect(() => ownedDirectory(store, { forbidden: 0o077 })).toThrow(/allowed mode bits/);
    expect(ownedDirectory(store, { forbidden: 0o077, tighten: true })).toBe(store);
    expect(statSync(store).mode & MODE_BITS).toBe(0o700);

    chmodSync(store, 0o775);
    expect(() => ownedDirectory(store, { forbidden: 0o077, tighten: true })).toThrow(
      /not privately owned/,
    );
  });

  it('rejects symlinked directories and regular files', () => {
    const target = join(home, 'real');
    mkdirSync(target, { mode: 0o700 });
    const link = join(home, 'linked');
    symlinkSync(target, link);
    expect(() => ownedDirectory(link)).toThrow(/ELOOP|ENOTDIR/);

    const file = join(home, 'file');
    writeFileSync(file, 'data', { mode: 0o600 });
    expect(() => ownedDirectory(file)).toThrow(/ENOTDIR/);
  });
});

describe('readOwnedBytes and readOwnedFile', () => {
  it('reads owned files, supports raw binary bytes, and returns undefined when absent', () => {
    expect(readOwnedBytes(join(home, 'missing'), { maxBytes: LIMIT_BYTES })).toBeUndefined();
    expect(readOwnedFile(join(home, 'missing'), { maxBytes: LIMIT_BYTES })).toBeUndefined();

    const binaryPath = join(home, 'binary');
    writeFileSync(binaryPath, BINARY_BYTES, { mode: 0o600 });
    const raw = readOwnedBytes(binaryPath, { maxBytes: LIMIT_BYTES, forbidden: 0o077 });
    expect(raw?.bytes.equals(BINARY_BYTES)).toBe(true);
    expect(raw !== undefined && isOwnedFile(raw.stat, 0o077)).toBe(true);

    const textPath = join(home, 'text');
    writeFileSync(textPath, 'hello', { mode: 0o600 });
    const text = readOwnedFile(textPath, { maxBytes: LIMIT_BYTES });
    expect(text?.text).toBe('hello');
  });

  it('rejects invalid UTF-8 in readOwnedFile while allowing it in readOwnedBytes', () => {
    const path = join(home, 'invalid-utf8');
    writeFileSync(path, INVALID_UTF8, { mode: 0o600 });
    expect(readOwnedBytes(path, { maxBytes: LIMIT_BYTES })?.bytes.equals(INVALID_UTF8)).toBe(true);
    expect(() => readOwnedFile(path, { maxBytes: LIMIT_BYTES })).toThrow(/encoded data/);
  });

  it('rejects symlinks, extra hard links, forbidden modes, and oversized files', () => {
    const real = join(home, 'real');
    const target = join(home, 'config');
    writeFileSync(real, 'content', { mode: 0o600 });
    symlinkSync(real, target);
    expect(() => readOwnedFile(target, { maxBytes: LIMIT_BYTES, forbidden: 0o077 })).toThrow(
      /ELOOP/,
    );

    rmSync(target);
    linkSync(real, target);
    expect(() => readOwnedFile(target, { maxBytes: LIMIT_BYTES, forbidden: 0o077 })).toThrow(
      /ownership checks/,
    );

    rmSync(real);
    expect(readOwnedFile(target, { maxBytes: LIMIT_BYTES, forbidden: 0o077 })?.text).toBe(
      'content',
    );

    chmodSync(target, 0o644);
    expect(() => readOwnedFile(target, { maxBytes: LIMIT_BYTES, forbidden: 0o077 })).toThrow(
      /ownership checks/,
    );

    writeFileSync(target, 'x'.repeat(LIMIT_BYTES + 1), { mode: 0o600 });
    chmodSync(target, 0o600);
    expect(() => readOwnedFile(target, { maxBytes: LIMIT_BYTES, forbidden: 0o077 })).toThrow(
      /exceeded 16 bytes/,
    );
  });
});

describe('replaceFile, checkUnchanged, and removeFileDurable', () => {
  it('replaces a file atomically with mode 0o600 and cleans up staging directories', () => {
    const target = join(home, 'config');
    writeFileSync(target, 'old', { mode: 0o644 });
    const existing = readOwnedFile(target, { maxBytes: LIMIT_BYTES });
    replaceFile(home, 'config', 'new', {
      prefix: STAGING_PREFIX,
      previous: existing?.stat,
      durable: true,
    });
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(statSync(target).mode & MODE_BITS).toBe(0o600);
    expect(readdirSync(home)).toEqual(['config']);
  });

  it('refuses to replace when a file appeared or changed since it was read', () => {
    const target = join(home, 'config');
    writeFileSync(target, 'old', { mode: 0o600 });
    expect(() =>
      replaceFile(home, 'config', 'new', { prefix: STAGING_PREFIX, previous: undefined }),
    ).toThrow(/state changed/);
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(readdirSync(home)).toEqual(['config']);

    const before = lstatSync(target, { bigint: true });
    writeFileSync(target, 'concurrent', { mode: 0o600 });
    expect(() => checkUnchanged(target, before)).toThrow(/metadata changed/);
    expect(() =>
      replaceFile(home, 'config', 'stale', { prefix: STAGING_PREFIX, previous: before }),
    ).toThrow(/metadata changed/);
    expect(readFileSync(target, 'utf8')).toBe('concurrent');
  });

  it('durably removes an existing file and ignores an absent file', () => {
    const target = join(home, 'token');
    writeFileSync(target, 'secret', { mode: 0o600 });
    removeFileDurable(home, 'token');
    expect(existsSync(target)).toBe(false);

    expect(() => removeFileDurable(home, 'token')).not.toThrow();
  });
});
