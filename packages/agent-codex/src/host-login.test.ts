import type {
  HostLoginAccess,
  HostTokenRequest,
  JsonValue,
  NativeHostGrant,
} from '@agent-box/agent-api';

import { HostGrantRejectedError, MINIMUM_VALIDITY_MS } from '@agent-box/agent-api';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { codexTokenProgram } from './codex-rpc.ts';
import { codexClient } from './host-login.ts';

const HOME = '/nonexistent/codex-profile-fixture';
const WORKSPACE = 'fixture-workspace';
const LOGIN_ID = 'native-login-fixture';
const OPENAI_CLAIMS = 'https://api.openai.com/auth';
const EXPIRY_SECONDS = 2_000_000_000;
const SECONDS_TO_MS = 1000;
const NOW = EXPIRY_SECONDS * SECONDS_TO_MS - 60 * 60_000;

type AuthClaims = {
  chatgpt_account_id?: string | undefined;
  chatgpt_account_is_fedramp?: boolean | undefined;
};
type Claims = { exp?: number; [OPENAI_CLAIMS]?: AuthClaims };
type Tokens = {
  id_token?: string | undefined;
  access_token?: string | undefined;
  refresh_token?: string | undefined;
  account_id?: string | undefined;
  login_owner_id?: string | undefined;
};
type RpcResponse = { authMethod?: string; authToken?: string | null } | string;

const jwt = (claims: Claims): string =>
  ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'fixture'].join('.');

const accountClaims = (extra: AuthClaims = {}) => ({
  [OPENAI_CLAIMS]: { chatgpt_account_id: WORKSPACE, ...extra },
  exp: EXPIRY_SECONDS,
});

const store = (tokens: Tokens = {}, authMode = 'chatgpt') => ({
  auth_mode: authMode,
  tokens: {
    id_token: jwt(accountClaims()),
    access_token: jwt(accountClaims()),
    refresh_token: 'fixture-only-refresh',
    account_id: WORKSPACE,
    login_owner_id: LOGIN_ID,
    ...tokens,
  },
});

const unexpected = (): never => {
  throw new Error('Unexpected host operation.');
};

const access = (overrides: Partial<HostLoginAccess> = {}): HostLoginAccess => ({
  home: HOME,
  capture: unexpected,
  captureProgram: unexpected,
  readDatabase: unexpected,
  readPrivateJson: unexpected,
  assertPrivateDatabase: unexpected,
  ...overrides,
});

const readStore = (record: JsonValue): NativeHostGrant =>
  codexClient.readGrant(
    access({
      readPrivateJson: (path) => {
        expect(path).toBe(join(HOME, 'auth.json'));
        return record;
      },
    }),
  );

const BEFORE: NativeHostGrant = {
  account: WORKSPACE,
  identity: LOGIN_ID,
  token: 'fixture-before',
  expiresAt: EXPIRY_SECONDS * SECONDS_TO_MS,
};

const request = (
  respond: (args: ReadonlyArray<string>) => RpcResponse,
  options: Partial<Pick<HostTokenRequest, 'before' | 'refresh' | 'now'>> = {},
): HostTokenRequest => ({
  ...access({
    captureProgram: (program, args) => {
      expect(program).toBe(codexTokenProgram);
      return JSON.stringify(respond(args));
    },
  }),
  before: BEFORE,
  refresh: false,
  now: NOW,
  ...options,
});

const issued = (authToken: string | null) => ({ authMethod: 'chatgpt', authToken });

describe('Codex host login grant', () => {
  it('reads the device grant through the host private-file reader', () => {
    const bearer = jwt(accountClaims());
    expect(readStore(store({ access_token: bearer }))).toEqual({
      account: WORKSPACE,
      identity: LOGIN_ID,
      token: bearer,
      expiresAt: EXPIRY_SECONDS * SECONDS_TO_MS,
    });
  });

  it('accepts an access token without an account claim', () => {
    const bearer = jwt({ exp: EXPIRY_SECONDS });
    expect(readStore(store({ access_token: bearer })).token).toBe(bearer);
  });

  it.each([
    ['an API key login', store({}, 'apikey')],
    ['a store without tokens', { auth_mode: 'chatgpt' }],
    ['a malformed account id', store({ account_id: 'not a workspace' })],
    ['a missing login owner', store({ login_owner_id: undefined })],
    ['a missing refresh token', store({ refresh_token: undefined })],
    ['an opaque access token', store({ access_token: 'opaque-bearer' })],
    ['an access token without expiry', store({ access_token: jwt({}) })],
    ['an id token for another workspace', store({ id_token: jwt({ exp: EXPIRY_SECONDS }) })],
    [
      'an access token for another workspace',
      store({
        access_token: jwt({ [OPENAI_CLAIMS]: { chatgpt_account_id: 'other' }, exp: 1 }),
      }),
    ],
    ['a non-object store', 'not a store'],
  ])('rejects %s', (_case, record) => {
    expect(() => readStore(record)).toThrow('The Codex profile has no usable device grant.');
  });

  it.each([
    ['id', { id_token: jwt(accountClaims({ chatgpt_account_is_fedramp: true })) }],
    ['access', { access_token: jwt(accountClaims({ chatgpt_account_is_fedramp: true })) }],
  ])('refuses a FedRAMP workspace named by the %s token', (_case, tokens) => {
    expect(() => readStore(store(tokens))).toThrow('requires a different inference route');
  });

  it('propagates a private-file violation from the host', () => {
    const refused = access({
      readPrivateJson: () => {
        throw new Error('Could not safely read the private host login profile.');
      },
    });
    expect(() => codexClient.readGrant(refused)).toThrow('Could not safely read');
  });
});

describe('Codex host login token', () => {
  it.each([
    ['a requested rotation', { refresh: true }, 'true'],
    ['a long-lived token', {}, 'false'],
    [
      'a token at exactly the minimum lifetime',
      { now: BEFORE.expiresAt - MINIMUM_VALIDITY_MS },
      'false',
    ],
    [
      'a token below the minimum lifetime',
      { now: BEFORE.expiresAt - MINIMUM_VALIDITY_MS + 1 },
      'true',
    ],
    ['an expired token', { now: BEFORE.expiresAt + 1 }, 'true'],
  ])('asks the app-server to refresh for %s', (_case, options, rotate) => {
    const args: Array<ReadonlyArray<string>> = [];
    const token = codexClient.resolveToken(
      request((received) => {
        args.push(received);
        return issued('fixture-bearer');
      }, options),
    );
    expect(token).toBe('fixture-bearer');
    expect(args).toEqual([[rotate]]);
  });

  it('maps a ChatGPT login without a token to a rejected grant', () => {
    const revoked = request(() => issued(null));
    expect(() => codexClient.resolveToken(revoked)).toThrow(HostGrantRejectedError);
    expect(() => codexClient.resolveToken(revoked)).toThrow(
      'The Codex grant was rejected. Create a new host login profile.',
    );
  });

  it.each([
    ['another auth method', { authMethod: 'apikey', authToken: 'fixture-bearer' }],
    ['a non-bearer token', issued('two words')],
    ['a missing token', { authMethod: 'chatgpt' }],
    ['a non-object response', 'fixture-bearer'],
  ])('reports %s as a retryable failure', (_case, response) => {
    const attempt = (): string => codexClient.resolveToken(request(() => response));
    expect(attempt).toThrow('Codex did not return a native ChatGPT access token.');
    expect(attempt).not.toThrow(HostGrantRejectedError);
  });

  it('reports malformed app-server output as a retryable failure', () => {
    const malformed = { ...request(() => ''), captureProgram: () => '{"authMethod":' };
    expect(() => codexClient.resolveToken(malformed)).toThrow('did not return a native');
  });
});
