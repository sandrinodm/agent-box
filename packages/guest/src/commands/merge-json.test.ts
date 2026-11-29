import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { isJsonObject, parseJson } from '../json.ts';
import { mergeJson } from './merge-json.ts';
import { requireEnv } from './require-env.ts';

const CONFIG_PATH = ['.agent', 'settings.json'];
const PRIVATE_STORE = ['.native', 'agent'];
const HTTP_UPDATE = { network: { useHttp1ForAgent: true } };
const MODE_BITS = 0o777;
const PRIVATE_DIR_MODE = 0o700;
const TEST_ENV_KEY = 'ABX_MERGE_JSON_TEST_ENV';
const OVERSIZED_BYTES = 260 * 1024;

let home: string;
let savedHomeEnv: string | undefined;

beforeEach(() => {
  savedHomeEnv = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'abx-guest-merge-json-'));
  process.env.HOME = home;
  delete process.env[TEST_ENV_KEY];
});

afterEach(() => {
  if (savedHomeEnv === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = savedHomeEnv;
  }

  delete process.env[TEST_ENV_KEY];
  rmSync(home, { recursive: true, force: true });
});

describe('mergeJson', () => {
  it('merges nested settings and creates owned private directories', () => {
    mkdirSync(join(home, '.agent'));
    const settings = join(home, ...CONFIG_PATH);
    writeFileSync(settings, '{"network":{"other":true,"useHttp1ForAgent":false},"version":1}');

    mergeJson({
      path: CONFIG_PATH,
      update: HTTP_UPDATE,
      privateDirectories: [PRIVATE_STORE],
    });

    const content = readFileSync(settings, 'utf8');
    expect(content.endsWith('\n')).toBe(true);
    expect(parseJson(content)).toEqual({
      network: { other: true, useHttp1ForAgent: true },
      version: 1,
    });
    expect(statSync(join(home, ...PRIVATE_STORE)).mode & MODE_BITS).toBe(PRIVATE_DIR_MODE);
  });

  it('applies defaults for a new file and leaves unchanged files untouched', () => {
    const payload = { path: CONFIG_PATH, update: HTTP_UPDATE, defaults: { version: 1 } };
    mergeJson(payload);

    const settings = join(home, ...CONFIG_PATH);
    const inode = statSync(settings).ino;
    expect(parseJson(readFileSync(settings, 'utf8'))).toEqual({ version: 1, ...HTTP_UPDATE });

    mergeJson(payload);
    expect(statSync(settings).ino).toBe(inode);
  });

  it('rejects symlinks, malformed JSON, non-object configs, and type conflicts', () => {
    mkdirSync(join(home, '.agent'));
    const settings = join(home, ...CONFIG_PATH);
    const unrelated = join(home, 'unrelated');
    writeFileSync(unrelated, '{}');
    symlinkSync(unrelated, settings);

    expect(() => mergeJson({ path: CONFIG_PATH, update: HTTP_UPDATE })).toThrow(/ELOOP/);
    expect(readFileSync(unrelated, 'utf8')).toBe('{}');

    rmSync(settings);
    writeFileSync(settings, '{"network":[]}');
    expect(() => mergeJson({ path: CONFIG_PATH, update: HTTP_UPDATE })).toThrow(
      /non-object config key/,
    );
    expect(readFileSync(settings, 'utf8')).toBe('{"network":[]}');

    writeFileSync(settings, '["not-an-object"]');
    expect(() => mergeJson({ path: CONFIG_PATH, update: HTTP_UPDATE })).toThrow(
      /must be an object/,
    );
  });

  it('rejects shared private directories and oversized outputs', () => {
    const sharedDir = join(home, '.native');
    mkdirSync(sharedDir, { mode: 0o755 });
    chmodSync(sharedDir, 0o755);
    expect(() =>
      mergeJson({
        path: CONFIG_PATH,
        update: HTTP_UPDATE,
        privateDirectories: [PRIVATE_STORE],
      }),
    ).toThrow(/allowed mode bits/);

    expect(() =>
      mergeJson({
        path: CONFIG_PATH,
        update: { blob: 'x'.repeat(OVERSIZED_BYTES) },
      }),
    ).toThrow(/exceeds/);
  });

  it('enforces requireEnv before creating any directories', () => {
    expect(() =>
      mergeJson({ path: CONFIG_PATH, update: HTTP_UPDATE, requireEnv: TEST_ENV_KEY }),
    ).toThrow(/not set/);
    expect(existsSync(join(home, '.agent'))).toBe(false);

    process.env[TEST_ENV_KEY] = 'present';
    expect(() => requireEnv({ name: TEST_ENV_KEY })).not.toThrow();
    mergeJson({ path: CONFIG_PATH, update: HTTP_UPDATE, requireEnv: TEST_ENV_KEY });
    expect(existsSync(join(home, ...CONFIG_PATH))).toBe(true);

    delete process.env[TEST_ENV_KEY];
    expect(() => requireEnv({ name: TEST_ENV_KEY })).toThrow(/not set/);
  });

  it('defines __proto__ as a plain own property without prototype pollution', () => {
    const patch = parseJson('{"__proto__":{"polluted":true},"ok":1}');
    if (!isJsonObject(patch)) {
      throw new Error('Expected test patch object');
    }

    mergeJson({ path: CONFIG_PATH, update: patch });
    const parsed = parseJson(readFileSync(join(home, ...CONFIG_PATH), 'utf8'));
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    expect(parsed).toMatchObject({ ok: 1 });
  });
});
