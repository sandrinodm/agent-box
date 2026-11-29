import {
  chmodSync,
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

import type { CodexAuthPayload } from '../types.ts';

import { isRecord, parseJson } from '../json.ts';
import { installCodexAuth } from './codex-auth.ts';

const ACCOUNT_ENV = 'ABX_CODEX_ACCOUNT_ID';
const HANDLE_ENV = 'ABX_CODEX_ACCESS_TOKEN';
const ACCOUNT = 'fixture-account-id';
const HANDLE = 'SMOL_PLACEHOLDER_CODEX_CHATGPT_1234567890ABCDEF1234567890ABCDEF';
const HANDLE_PATTERN = '^SMOL_PLACEHOLDER_CODEX_CHATGPT_[0-9A-F]{32}$';
const STUB_SIGNATURE = 'agent-box-guest';
const AUTH_LIMIT_BYTES = 16 * 1024;
const IDENTITY_LIFETIME_SECONDS = 3600;
const MODE_BITS = 0o777;
const NATIVE_SETTINGS = 'model = "fixture-model"\n';
const NATIVE_AUTH = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { access_token: 'fixture-native' },
});

const PAYLOAD: CodexAuthPayload = {
  accountEnv: ACCOUNT_ENV,
  handleEnv: HANDLE_ENV,
  handlePattern: HANDLE_PATTERN,
  identityLifetimeSeconds: IDENTITY_LIFETIME_SECONDS,
  stubSignature: STUB_SIGNATURE,
  maxBytes: AUTH_LIMIT_BYTES,
};

type SavedCodexEnv = {
  readonly HOME: string | undefined;
  readonly CODEX_HOME: string | undefined;
  readonly account: string | undefined;
  readonly handle: string | undefined;
};

let home: string;
let savedEnv: SavedCodexEnv;

beforeEach(() => {
  savedEnv = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    account: process.env[ACCOUNT_ENV],
    handle: process.env[HANDLE_ENV],
  };
  home = mkdtempSync(join(tmpdir(), 'abx-guest-codex-auth-'));
  process.env.HOME = home;
  process.env.CODEX_HOME = join(home, '.codex');
  process.env[ACCOUNT_ENV] = ACCOUNT;
  process.env[HANDLE_ENV] = HANDLE;
});

afterEach(() => {
  restoreEnv('HOME', savedEnv.HOME);
  restoreEnv('CODEX_HOME', savedEnv.CODEX_HOME);
  restoreEnv(ACCOUNT_ENV, savedEnv.account);
  restoreEnv(HANDLE_ENV, savedEnv.handle);
  rmSync(home, { recursive: true, force: true });
});

describe('installCodexAuth', () => {
  it('installs the unsigned stub JWT privately and preserves sibling settings', () => {
    installCodexAuth(PAYLOAD);

    const authFile = join(home, '.codex', 'auth.json');
    const settingsFile = join(home, '.codex', 'config.toml');
    writeFileSync(settingsFile, NATIVE_SETTINGS);
    installCodexAuth(PAYLOAD);

    const parsed = parseJson(readFileSync(authFile, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.tokens)) {
      throw new Error('Expected parsed auth.json object');
    }

    expect(parsed.auth_mode).toBe('chatgptAuthTokens');
    expect(parsed.OPENAI_API_KEY).toBeNull();
    expect(parsed.tokens).toMatchObject({
      access_token: HANDLE,
      refresh_token: '',
      account_id: ACCOUNT,
    });
    expect(typeof parsed.tokens.id_token === 'string').toBe(true);
    expect(String(parsed.tokens.id_token).endsWith('.' + STUB_SIGNATURE)).toBe(true);
    expect(statSync(authFile).mode & MODE_BITS).toBe(0o600);
    expect(readFileSync(settingsFile, 'utf8')).toBe(NATIVE_SETTINGS);
  });

  it('rejects raw tokens, invalid accounts, and unexpected CODEX_HOME', () => {
    process.env[HANDLE_ENV] = 'sk-raw-secret-token';
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/access handle/);

    process.env[HANDLE_ENV] = HANDLE;
    process.env[ACCOUNT_ENV] = 'bad/account';
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/account identifier/);

    process.env[ACCOUNT_ENV] = ACCOUNT;
    process.env.CODEX_HOME = join(home, 'other');
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/CODEX_HOME/);
  });

  it('refuses to overwrite a native login, shared-mode file, or symlink', () => {
    installCodexAuth(PAYLOAD);
    const authFile = join(home, '.codex', 'auth.json');
    writeFileSync(authFile, NATIVE_AUTH, { mode: 0o600 });
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/non-managed/);
    expect(readFileSync(authFile, 'utf8')).toBe(NATIVE_AUTH);

    rmSync(authFile);
    installCodexAuth(PAYLOAD);
    chmodSync(authFile, 0o644);
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/ownership checks/);

    rmSync(authFile);
    const target = join(home, 'outside');
    writeFileSync(target, NATIVE_AUTH, { mode: 0o600 });
    symlinkSync(target, authFile);
    expect(() => installCodexAuth(PAYLOAD)).toThrow(/ELOOP/);
  });
});

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
};
