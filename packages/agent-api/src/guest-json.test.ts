import {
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

import { guestJsonSetup } from './guest-json.ts';
import { runGuestScript } from './guest-script.fixture.ts';
import { decodeJson } from './json.ts';

const CONFIG = ['.agent', 'settings.json'];
const NATIVE_STORE = ['.native', 'agent'];
const HTTP_ONE = { network: { useHttp1ForAgent: true } };
const PRIVATE_MODE = 0o700;
const MODE_BITS = 0o777;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'abx-guest-json-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('guestJsonSetup', () => {
  it('merges a selected setting and creates an owned private login directory', () => {
    mkdirSync(join(home, '.agent'));
    const settings = join(home, ...CONFIG);
    writeFileSync(settings, '{"network":{"other":true,"useHttp1ForAgent":false},"version":1}');

    const result = runSetup({ path: CONFIG, update: HTTP_ONE, privateDirectories: [NATIVE_STORE] });
    expect(result.status).toBe(0);
    expect(decodeJson(readFileSync(settings, 'utf8'))).toEqual({
      network: { other: true, useHttp1ForAgent: true },
      version: 1,
    });
    expect(statSync(join(home, ...NATIVE_STORE)).mode & MODE_BITS).toBe(PRIVATE_MODE);
  });

  it('uses defaults for a new file and keeps unchanged content in place', () => {
    const options = { path: CONFIG, update: HTTP_ONE, defaults: { version: 1 } };
    expect(runSetup(options).status).toBe(0);

    const settings = join(home, ...CONFIG);
    const inode = statSync(settings).ino;
    expect(decodeJson(readFileSync(settings, 'utf8'))).toEqual({ version: 1, ...HTTP_ONE });
    expect(runSetup(options).status).toBe(0);
    expect(statSync(settings).ino).toBe(inode);
  });

  it('rejects symlinks and malformed config without modifying their contents', () => {
    mkdirSync(join(home, '.agent'));
    const settings = join(home, ...CONFIG);
    const unrelated = join(home, 'unrelated');
    writeFileSync(unrelated, '{}');
    symlinkSync(unrelated, settings);

    const options = { path: CONFIG, update: HTTP_ONE };
    expect(runSetup(options).status).toBe(1);
    expect(readFileSync(unrelated, 'utf8')).toBe('{}');

    rmSync(settings);
    writeFileSync(settings, '{"network":[]}');
    expect(runSetup(options).status).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe('{"network":[]}');
  });

  it('requires the selected credential environment variable before any writes', () => {
    const missing = runSetup({ path: CONFIG, update: HTTP_ONE, requireEnv: 'TEST_CREDENTIAL' });
    expect(missing.status).toBe(1);
    expect(existsSync(join(home, '.agent'))).toBe(false);
  });
});

const runSetup = (options: Parameters<typeof guestJsonSetup>[0]): { status: number | null } => {
  return runGuestScript(guestJsonSetup(options), { HOME: home });
};
