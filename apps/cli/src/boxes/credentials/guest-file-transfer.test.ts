import type { GuestProfile } from '@agent-box/agent-api';

import { decodeJson } from '@agent-box/agent-api';
import { runGuestCommand } from '@agent-box/guest/testing';
import {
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
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { guestFileTransferCommand } from './guest-file-transfer.ts';

const LIMIT_BYTES = 32 * 1024;
const homes: Array<string> = [];

const OPAQUE: GuestProfile = { directory: '.config/tool', file: 'token', format: 'opaque' };
const CLAUDE: GuestProfile = { directory: '.claude', file: '.credentials.json', format: 'claude' };
const CODEX: GuestProfile = { directory: '.codex', file: 'auth.json', format: 'codex' };
const CLAUDE_GRANT = { claudeAiOauth: { accessToken: 'access', refreshToken: 'refresh' } };
const CODEX_GRANT = {
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: { access_token: 'a', refresh_token: 'r', id_token: 'i' },
  last_refresh: '2026-01-01T00:00:00Z',
};

const encode = (value: unknown): string =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');

const fromBase64 = (value: string): string => Buffer.from(value, 'base64').toString('utf8');

const newHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), 'abx-guest-transfer-'));
  homes.push(home);
  return home;
};

const transfer = (home: string, action: 'read' | 'write', target: GuestProfile, stdin = '') => {
  const command = guestFileTransferCommand({ action, home, file: target, maxBytes: LIMIT_BYTES });
  const result = runGuestCommand(command, { stdin });
  return { code: result.status, stdout: result.stdout };
};

afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe('guestFileTransfer', () => {
  it('writes an opaque grant privately, reads it back and removes it on an empty write', () => {
    const home = newHome();
    expect(transfer(home, 'read', OPAQUE)).toEqual({ code: 0, stdout: '' });
    expect(transfer(home, 'write', OPAQUE, encode('secret'))).toEqual({ code: 0, stdout: '' });

    const path = join(home, OPAQUE.directory, OPAQUE.file);
    expect(readFileSync(path, 'utf8')).toBe('secret');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.config')).mode & 0o777).toBe(0o700);
    expect(transfer(home, 'read', OPAQUE)).toEqual({ code: 0, stdout: encode('secret') });

    expect(transfer(home, 'write', OPAQUE)).toEqual({ code: 0, stdout: '' });
    expect(transfer(home, 'read', OPAQUE)).toEqual({ code: 0, stdout: '' });
  });

  it('moves only the Claude login and keeps unrelated sessions in the guest file', () => {
    const home = newHome();
    mkdirSync(join(home, CLAUDE.directory), { mode: 0o700 });
    const path = join(home, CLAUDE.directory, CLAUDE.file);
    writeFileSync(path, JSON.stringify({ mcpOAuth: { tool: 'kept' } }), { mode: 0o600 });

    expect(transfer(home, 'read', CLAUDE)).toEqual({ code: 0, stdout: '' });
    expect(transfer(home, 'write', CLAUDE, encode(CLAUDE_GRANT)).code).toBe(0);
    expect(decodeJson(readFileSync(path, 'utf8'))).toEqual({
      mcpOAuth: { tool: 'kept' },
      ...CLAUDE_GRANT,
    });
    expect(decodeJson(fromBase64(transfer(home, 'read', CLAUDE).stdout))).toEqual(CLAUDE_GRANT);

    expect(transfer(home, 'write', CLAUDE).code).toBe(0);
    expect(decodeJson(readFileSync(path, 'utf8'))).toEqual({ mcpOAuth: { tool: 'kept' } });
  });

  it('reduces a Codex login to its ChatGPT tokens and rejects an API-key login', () => {
    const home = newHome();
    const stored = { ...CODEX_GRANT, extra: 'dropped' };
    expect(transfer(home, 'write', CODEX, encode(stored)).code).toBe(0);
    expect(decodeJson(fromBase64(transfer(home, 'read', CODEX).stdout))).toEqual(CODEX_GRANT);

    const apiKey = { ...CODEX_GRANT, OPENAI_API_KEY: 'sk-test' };
    expect(transfer(home, 'write', CODEX, encode(apiKey))).toEqual({ code: 1, stdout: '' });
    expect(decodeJson(fromBase64(transfer(home, 'read', CODEX).stdout))).toEqual(CODEX_GRANT);
  });

  it('fails without output for a linked file, a linked store or an oversized grant', () => {
    const home = newHome();
    mkdirSync(join(home, '.config', 'tool'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'outside'), 'secret', { mode: 0o600 });
    symlinkSync(join(home, 'outside'), join(home, OPAQUE.directory, OPAQUE.file));
    expect(transfer(home, 'read', OPAQUE)).toEqual({ code: 1, stdout: '' });

    const linked = newHome();
    mkdirSync(join(linked, 'real'), { mode: 0o700 });
    symlinkSync(join(linked, 'real'), join(linked, '.codex'));
    expect(transfer(linked, 'write', CODEX, encode(CODEX_GRANT))).toEqual({ code: 1, stdout: '' });

    const large = newHome();
    expect(transfer(large, 'write', OPAQUE, encode('x'.repeat(LIMIT_BYTES + 1))).code).toBe(0);
    expect(transfer(large, 'read', OPAQUE)).toEqual({ code: 1, stdout: '' });
  });
});
