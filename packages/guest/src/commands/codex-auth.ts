import { join } from 'node:path';

import type { CodexAuthPayload } from '../types.ts';

import { guestHome, ownedDirectory, readOwnedFile, replaceFile } from '../files.ts';
import { isRecord, parseJson } from '../json.ts';

/**
 * Allowed format for the Codex account identifier (`1` to `128` ASCII alphanumeric, underscore, or
 * hyphen characters).
 */
const ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Subdirectory below `$HOME` that `CODEX_HOME` must resolve to.
 */
const CODEX_DIRECTORY = '.codex';

/**
 * File name inside `$CODEX_HOME` where the managed auth stub JSON is stored.
 */
const AUTH_FILE_NAME = 'auth.json';

/**
 * Temporary sibling file prefix used during atomic replacement of `auth.json`.
 */
const STAGING_PREFIX = '.abx-auth-';

/**
 * Permission bits (`0o077`) forbidden on an existing `auth.json` file so group- or world-accessible
 * files are rejected.
 */
const PRIVATE_FILE_FORBIDDEN = 0o077;

/**
 * Codex `auth_mode` value expected for managed external ChatGPT token-sharing stubs.
 */
const AUTH_MODE = 'chatgptAuthTokens';

/**
 * Placeholder `iss` claim embedded in the unsigned stub JWT identity token.
 */
const STUB_ISSUER = 'https://auth.openai.com';

/**
 * Placeholder `aud` claim embedded in the unsigned stub JWT identity token.
 */
const STUB_AUDIENCE = 'codex';

/**
 * Placeholder `sub` claim embedded in the unsigned stub JWT identity token.
 */
const STUB_SUBJECT = 'agent-box-guest';

/**
 * Placeholder non-routable `email` claim embedded in the unsigned stub JWT identity token.
 */
const STUB_EMAIL = 'codex@guest.invalid';

/**
 * Milliseconds per second, used to convert `Date.now()` into Unix epoch seconds for JWT timestamps.
 */
const MS_PER_SECOND = 1000;

/**
 * Installs the managed Codex external-token stub into `$CODEX_HOME/auth.json` with mode `0o600`.
 * Rejects invalid account IDs, raw tokens, mismatched `CODEX_HOME`, oversized or shared existing
 * files, and native user logins lacking the stub signature. Throws on any validation or I/O error
 * without including secret values in the message.
 */
export const installCodexAuth = (payload: CodexAuthPayload): void => {
  const home = guestHome();
  const account = process.env[payload.accountEnv] ?? '';
  if (!ACCOUNT_PATTERN.test(account)) {
    throw new Error('Codex account identifier is missing or invalid');
  }

  const handle = process.env[payload.handleEnv] ?? '';
  const handlePattern = new RegExp(payload.handlePattern);
  if (!handlePattern.test(handle)) {
    throw new Error('Codex access handle is missing or does not match expected format');
  }

  const codexHome = process.env.CODEX_HOME;
  if (codexHome !== join(home, CODEX_DIRECTORY)) {
    throw new Error('CODEX_HOME must point to the guest .codex directory');
  }

  const identity = buildStubIdentity(payload.identityLifetimeSeconds, payload.stubSignature);
  const data = {
    auth_mode: AUTH_MODE,
    OPENAI_API_KEY: null,
    tokens: {
      id_token: identity,
      access_token: handle,
      refresh_token: '',
      account_id: account,
    },
    last_refresh: new Date().toISOString(),
  };

  ownedDirectory(codexHome, { create: true });
  const target = join(codexHome, AUTH_FILE_NAME);
  const existing = readOwnedFile(target, {
    maxBytes: payload.maxBytes,
    forbidden: PRIVATE_FILE_FORBIDDEN,
  });
  if (existing !== undefined) {
    assertManagedStub(existing.text, payload.stubSignature);
  }

  replaceFile(codexHome, AUTH_FILE_NAME, JSON.stringify(data), {
    prefix: STAGING_PREFIX,
    previous: existing?.stat,
  });
};

/**
 * Unsigned JWT header encoded into the first segment of the managed Codex stub identity token.
 */
type JwtHeader = {
  /**
   * Signing algorithm identifier, fixed to `'none'` because the stub token is unsigned.
   */
  readonly alg: 'none';

  /**
   * Token type identifier, fixed to `'JWT'`.
   */
  readonly typ: 'JWT';
};

/**
 * Placeholder JWT payload claims encoded into the second segment of the managed stub identity
 * token.
 */
type JwtClaims = {
  /**
   * Issuer URI identifying the simulated OpenAI authentication authority.
   */
  readonly iss: string;

  /**
   * Intended audience identifier expected by the Codex CLI.
   */
  readonly aud: string;

  /**
   * Synthetic subject identifier representing the guest VM session.
   */
  readonly sub: string;

  /**
   * Synthetic non-routable email address populated for local display only.
   */
  readonly email: string;

  /**
   * Token issuance timestamp in whole Unix epoch seconds.
   */
  readonly iat: number;

  /**
   * Token expiration timestamp in whole Unix epoch seconds (`iat + lifetimeSeconds`).
   */
  readonly exp: number;
};

/**
 * Serializes a JWT header or claims object to UTF-8 JSON and encodes it as unpadded base64url.
 */
const encodeBase64Url = (value: JwtHeader | JwtClaims): string => {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
};

/**
 * Builds an unsigned three-segment stub JWT ending in `stubSignature` with an expiration
 * `lifetimeSeconds` after the current Unix epoch second.
 */
const buildStubIdentity = (lifetimeSeconds: number, stubSignature: string): string => {
  const now = Math.floor(Date.now() / MS_PER_SECOND);
  return [
    encodeBase64Url({ alg: 'none', typ: 'JWT' }),
    encodeBase64Url({
      iss: STUB_ISSUER,
      aud: STUB_AUDIENCE,
      sub: STUB_SUBJECT,
      email: STUB_EMAIL,
      iat: now,
      exp: now + lifetimeSeconds,
    }),
    stubSignature,
  ].join('.');
};

/**
 * Verifies that an existing `auth.json` file is an earlier managed stub carrying `stubSignature` so
 * a native user login is never overwritten. Throws if the file is malformed or lacks the
 * signature.
 */
const assertManagedStub = (text: string, stubSignature: string): void => {
  // Only an earlier stub may be replaced. A native login in this file belongs to the user.
  const current = parseJson(text);
  if (!isRecord(current) || current.auth_mode !== AUTH_MODE || !isRecord(current.tokens)) {
    throw new Error('Refusing to overwrite a non-managed Codex auth file');
  }

  const idToken = current.tokens.id_token;
  if (typeof idToken !== 'string' || !idToken.endsWith('.' + stubSignature)) {
    throw new Error('Refusing to overwrite a Codex auth file without the managed stub signature');
  }
};
