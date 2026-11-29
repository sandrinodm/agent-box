import type { HostLoginAccess, HostLoginClient, NativeHostGrant } from '@agent-box/agent-api';

import {
  asRecord,
  HostGrantRejectedError,
  isBearer,
  isExpiration,
  MINIMUM_VALIDITY_MS,
  parseJson,
} from '@agent-box/agent-api';
import { join } from 'node:path';

import { codexTokenProgram } from './codex-rpc.ts';

/**
 * Validation pattern for Codex workspace account IDs and login owner identifiers.
 */
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * Matches a three-segment compact JWT and captures the base64url-encoded payload segment.
 */
const JWT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/u;

/**
 * Multiplier converting JWT `exp` claims in seconds to JavaScript epoch milliseconds.
 */
const SECONDS_TO_MS = 1000;

/**
 * JWT claim namespace holding OpenAI ChatGPT workspace metadata.
 */
const OPENAI_AUTH_CLAIMS = 'https://api.openai.com/auth';

/**
 * CLI arguments that run Codex interactive device-code login with file-backed credentials.
 */
const LOGIN_ARGS = ['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'];

/**
 * OpenAI workspace metadata extracted from the auth claim namespace of a Codex JWT.
 */
type CodexAuthClaims = {
  /**
   * ChatGPT workspace account ID string from `chatgpt_account_id`, when it is a string.
   */
  readonly accountId: string | undefined;

  /**
   * True when `chatgpt_account_id` was present in the claim object but was not a string.
   */
  readonly hasInvalidAccountId: boolean;

  /**
   * True when the workspace is marked FedRAMP and requires an unsupported inference route.
   */
  readonly isFedramp: boolean;
};

/**
 * Validated subset of claims decoded from a Codex access or ID JWT.
 */
type CodexJwtClaims = {
  /**
   * Positive safe-integer expiration timestamp in seconds since epoch, when valid.
   */
  readonly exp: number | undefined;

  /**
   * Decoded OpenAI auth namespace claims, when present as a JSON object.
   */
  readonly auth: CodexAuthClaims | undefined;
};

/**
 * The Codex CLI as a host login owner. Tokens come from its app-server, which refreshes on demand.
 */
export const codexClient: HostLoginClient = {
  /**
   * The agent whose native binary signs in. It keys host profiles and login references.
   */
  agent: 'codex',

  /**
   * Human-readable product name shown in host login prompts and status output.
   */
  label: 'Codex',

  /**
   * Linux npm installs link this reviewed Node entrypoint into the prefix bin directory.
   */
  linuxPackage: { name: '@openai/codex', entry: 'bin/codex.js' },

  /**
   * The app-server token exchange runs through a trusted system Node.
   */
  helper: 'node',

  /**
   * Arguments passed to the pinned Codex binary to start interactive device login.
   */
  loginArgs: LOGIN_ARGS,

  /**
   * Confines Codex configuration and credential files to the private profile home.
   */
  environment: (home) => ({ CODEX_HOME: home }),

  /**
   * Formats the expected `codex --version` output for a pinned release version.
   */
  versionOutput: (version) => `codex-cli ${version}`,

  /**
   * Reads and validates the stored ChatGPT device grant without triggering token refresh.
   */
  readGrant: (access) => readCodexGrant(access),

  /**
   * Requests a current ChatGPT access token from the Codex app-server, rotating when requested or
   * near expiry.
   */
  resolveToken: ({ captureProgram, before, refresh, now }) => {
    const rotate = refresh || isNearExpiry(before, now);
    return codexGrantToken(captureProgram(codexTokenProgram, [String(rotate)]));
  },

  /**
   * Codex's app-server supports forcing token rotation even before the current bearer expires.
   */
  refreshOnDemand: true,
};

/**
 * Reads the native Codex account, rejecting non-device auth and unsupported account routes.
 */
const readCodexGrant = ({ home, readPrivateJson }: HostLoginAccess): NativeHostGrant => {
  const auth = asRecord(readPrivateJson(join(home, 'auth.json')));
  const tokens = asRecord(auth?.tokens);
  if (auth?.auth_mode !== 'chatgpt' || tokens === undefined) {
    throw invalidCodexGrant();
  }

  const account = tokens.account_id;
  const identity = tokens.login_owner_id;
  if (!isIdentifier(account) || !isIdentifier(identity)) {
    throw invalidCodexGrant();
  }

  const token = tokens.access_token;
  const access = jwtClaims(token);
  const id = jwtClaims(tokens.id_token);
  if (!isBearer(token) || !isBearer(tokens.refresh_token) || access?.exp === undefined) {
    throw invalidCodexGrant();
  }

  assertWorkspaceClaims(account, id?.auth, access.auth);
  return { account, identity, token, expiresAt: access.exp * SECONDS_TO_MS };
};

/**
 * Verifies that the ID and access token workspace claims match the profile account and are not
 * FedRAMP-restricted.
 */
const assertWorkspaceClaims = (
  account: string,
  idAuth: CodexAuthClaims | undefined,
  accessAuth: CodexAuthClaims | undefined,
): void => {
  if (idAuth === undefined || idAuth.accountId !== account) {
    throw invalidCodexGrant();
  }

  if (
    accessAuth !== undefined &&
    (accessAuth.hasInvalidAccountId ||
      (accessAuth.accountId !== undefined && accessAuth.accountId !== account))
  ) {
    throw invalidCodexGrant();
  }

  if (idAuth.isFedramp || accessAuth?.isFedramp === true) {
    throw new Error('This Codex workspace requires a different inference route.');
  }
};

/**
 * Decodes the token-only Codex RPC response, with a separate diagnostic for a rejected grant.
 */
const codexGrantToken = (output: string): string => {
  const result = asRecord(parseJson(output));
  if (result?.authMethod === 'chatgpt' && result.authToken === null) {
    throw new HostGrantRejectedError(
      'The Codex grant was rejected. Create a new host login profile.',
    );
  }

  if (result?.authMethod !== 'chatgpt' || !isBearer(result.authToken)) {
    throw new Error('Codex did not return a native ChatGPT access token.');
  }

  return result.authToken;
};

/**
 * Identifies whether Codex should attempt native refresh before issuing a short-lived token.
 */
const isNearExpiry = (grant: NativeHostGrant, now: number): boolean => {
  return grant.expiresAt - now < MINIMUM_VALIDITY_MS;
};

/**
 * Decodes the OpenAI auth claim namespace object from a JWT payload, or returns `undefined` when
 * absent or not an object.
 */
const parseAuthClaims = (value: unknown): CodexAuthClaims | undefined => {
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }

  const rawAccountId = record.chatgpt_account_id;
  return {
    accountId: typeof rawAccountId === 'string' ? rawAccountId : undefined,
    hasInvalidAccountId: rawAccountId !== undefined && typeof rawAccountId !== 'string',
    isFedramp: record.chatgpt_account_is_fedramp === true,
  };
};

/**
 * Decodes the payload segment of a compact JWT without verifying its signature, returning the
 * validated subset of claims needed for grant checks.
 */
const jwtClaims = (value: unknown): CodexJwtClaims | undefined => {
  if (!isBearer(value)) {
    return undefined;
  }

  const payload = JWT.exec(value)?.[1];
  if (payload === undefined) {
    return undefined;
  }

  const record = asRecord(parseJson(Buffer.from(payload, 'base64url').toString('utf8')));
  if (record === undefined) {
    return undefined;
  }

  return {
    exp: isExpiration(record.exp) ? record.exp : undefined,
    auth: parseAuthClaims(record[OPENAI_AUTH_CLAIMS]),
  };
};

/**
 * Returns true when `value` is a non-empty Codex account or owner identifier matching `ACCOUNT_ID`.
 */
const isIdentifier = (value: unknown): value is string => {
  return typeof value === 'string' && ACCOUNT_ID.test(value);
};

/**
 * Creates the standard error thrown when a Codex profile lacks a usable ChatGPT device grant.
 */
const invalidCodexGrant = (): Error => new Error('The Codex profile has no usable device grant.');
