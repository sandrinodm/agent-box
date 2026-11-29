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

import type { GuestProfileFormat, ProfileTransferPayload } from '../types.ts';

import { parseJson } from '../json.ts';
import { transferProfile } from './profile-transfer.ts';

const LIMIT_BYTES = 32 * 1024;
const MODE_BITS = 0o777;
const CLAUDE_GRANT = { claudeAiOauth: { accessToken: 'access', refreshToken: 'refresh' } };
const CODEX_GRANT = {
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: { access_token: 'a', refresh_token: 'r', id_token: 'i' },
  last_refresh: '2026-01-01T00:00:00Z',
};
const BINARY_GRANT = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'abx-guest-profile-transfer-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('transferProfile', () => {
  it('writes an opaque grant privately, reads it back, and removes it on empty write', () => {
    const read = makePayload('read', '.config/tool', 'token', 'opaque');
    const write = makePayload('write', '.config/tool', 'token', 'opaque');

    expect(transferProfile(read)).toBeUndefined();
    transferProfile(write, BINARY_GRANT);

    const path = join(home, '.config', 'tool', 'token');
    expect(readFileSync(path).equals(BINARY_GRANT)).toBe(true);
    expect(statSync(path).mode & MODE_BITS).toBe(0o600);
    expect(statSync(join(home, '.config')).mode & MODE_BITS).toBe(0o700);
    expect(transferProfile(read)?.equals(BINARY_GRANT)).toBe(true);

    transferProfile(write, Buffer.alloc(0));
    expect(existsSync(path)).toBe(false);
    expect(transferProfile(read)).toBeUndefined();
  });

  it('throws on reading an empty credential file', () => {
    mkdirSync(join(home, '.config', 'tool'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'tool', 'token'), '', { mode: 0o600 });
    expect(() => transferProfile(makePayload('read', '.config/tool', 'token', 'opaque'))).toThrow(
      /must not be empty/,
    );
  });

  it('preserves unrelated Claude keys on write and removal, and bounds only the grant', () => {
    const read = makePayload('read', '.claude', '.credentials.json', 'claude');
    const write = makePayload('write', '.claude', '.credentials.json', 'claude');
    const dir = join(home, '.claude');
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, '.credentials.json');
    const largeOther = { mcpOAuth: { tool: 'kept', padding: 'p'.repeat(LIMIT_BYTES + 1024) } };
    writeFileSync(file, JSON.stringify(largeOther), { mode: 0o600 });

    expect(transferProfile(read)).toBeUndefined();

    transferProfile(write, Buffer.from(JSON.stringify(CLAUDE_GRANT)));
    expect(parseJson(readFileSync(file, 'utf8'))).toEqual({ ...largeOther, ...CLAUDE_GRANT });

    const extracted = transferProfile(read);
    expect(extracted !== undefined && parseJson(extracted.toString('utf8'))).toEqual(CLAUDE_GRANT);

    transferProfile(write);
    expect(parseJson(readFileSync(file, 'utf8'))).toEqual(largeOther);

    // Removing the only key deletes the credentials file completely.
    writeFileSync(file, JSON.stringify(CLAUDE_GRANT), { mode: 0o600 });
    transferProfile(write);
    expect(existsSync(file)).toBe(false);
  });

  it('reduces a Codex login to ChatGPT tokens and rejects an API-key login', () => {
    const read = makePayload('read', '.codex', 'auth.json', 'codex');
    const write = makePayload('write', '.codex', 'auth.json', 'codex');
    const withExtra = { ...CODEX_GRANT, extra: 'dropped' };
    transferProfile(write, Buffer.from(JSON.stringify(withExtra)));

    const extracted = transferProfile(read);
    expect(extracted !== undefined && parseJson(extracted.toString('utf8'))).toEqual(CODEX_GRANT);

    const apiKey = { ...CODEX_GRANT, OPENAI_API_KEY: 'sk-test' };
    expect(() => transferProfile(write, Buffer.from(JSON.stringify(apiKey)))).toThrow(
      /OPENAI_API_KEY/,
    );
    const stillValid = transferProfile(read);
    expect(stillValid !== undefined && parseJson(stillValid.toString('utf8'))).toEqual(CODEX_GRANT);
  });

  it('rejects symlinks, oversized reads, upward traversal, and world-writable homes', () => {
    mkdirSync(join(home, '.config', 'tool'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'outside'), 'secret', { mode: 0o600 });
    symlinkSync(join(home, 'outside'), join(home, '.config', 'tool', 'token'));
    expect(() => transferProfile(makePayload('read', '.config/tool', 'token', 'opaque'))).toThrow(
      /ELOOP/,
    );

    mkdirSync(join(home, 'real'), { mode: 0o700 });
    symlinkSync(join(home, 'real'), join(home, '.codex'));
    expect(() =>
      transferProfile(
        makePayload('write', '.codex', 'auth.json', 'codex'),
        Buffer.from(JSON.stringify(CODEX_GRANT)),
      ),
    ).toThrow(/ELOOP|ENOTDIR/);

    expect(() => transferProfile(makePayload('read', '../escape', 'token', 'opaque'))).toThrow(
      /traverse upward/,
    );
    expect(() => transferProfile(makePayload('read', '.config', 'sub/token', 'opaque'))).toThrow(
      /single path segment/,
    );

    const oversizedPayload = makePayload('write', '.opaque', 'big', 'opaque');
    transferProfile(oversizedPayload, Buffer.from('x'.repeat(LIMIT_BYTES + 1)));
    expect(() => transferProfile(makePayload('read', '.opaque', 'big', 'opaque'))).toThrow(
      /exceeded/,
    );

    chmodSync(home, 0o777);
    expect(() => transferProfile(makePayload('read', '.opaque', 'big', 'opaque'))).toThrow(
      /not privately owned/,
    );
  });
});

const makePayload = (
  action: 'read' | 'write',
  directory: string,
  file: string,
  format: GuestProfileFormat,
): ProfileTransferPayload => ({
  action,
  home,
  directory,
  file,
  format,
  maxBytes: LIMIT_BYTES,
});
