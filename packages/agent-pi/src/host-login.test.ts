import type {
  HostLoginAccess,
  HostTokenRequest,
  JsonValue,
  NativeHostGrant,
} from '@agent-box/agent-api';

import { HostGrantRejectedError, MINIMUM_VALIDITY_MS } from '@agent-box/agent-api';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { piClient } from './host-login.ts';

const HOME = '/nonexistent/pi-profile-fixture';
const CLIENT_ID = 'issued-pi-client';
const IDENTITY = 'pi-' + createHash('sha256').update(CLIENT_ID).digest('hex');
const NOW = 1_900_000_000_000;
const LIFETIME_MS = 15 * 60_000;
const BEARER_ARGS = ['auth', 'print-bearer-token', '--provider', 'openai', '--min-expiry'];
const NORMAL_MINIMUM = `${MINIMUM_VALIDITY_MS}ms`;

type Fields = {
  type?: string | undefined;
  access?: string | undefined;
  refresh?: string | undefined;
  expires?: number | undefined;
  clientId?: string | undefined;
  scopes?: Array<string> | undefined;
};

const store = (fields: Fields = {}) => ({
  openai: {
    type: 'oauth',
    access: 'synthetic-pi-initial',
    refresh: 'synthetic-pi-refresh',
    expires: NOW + LIFETIME_MS,
    clientId: CLIENT_ID,
    scopes: ['chatgpt.tokens.use.direct'],
    ...fields,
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
  piClient.readGrant(
    access({
      readPrivateJson: (path) => {
        expect(path).toBe(join(HOME, 'auth.json'));
        return record;
      },
    }),
  );

const BEFORE: NativeHostGrant = {
  account: IDENTITY,
  identity: IDENTITY,
  token: 'synthetic-pi-initial',
  expiresAt: NOW + LIFETIME_MS,
};

const request = (
  overrides: Partial<HostTokenRequest>,
  calls: Array<ReadonlyArray<string>> = [],
): HostTokenRequest => ({
  ...access({
    capture: (args) => {
      calls.push(args);
      return 'synthetic-pi-bearer\n';
    },
  }),
  before: BEFORE,
  refresh: false,
  now: NOW,
  ...overrides,
});

const minimumOf = (args: ReadonlyArray<string> | undefined): string | undefined => {
  expect(args?.slice(0, -1)).toEqual(BEARER_ARGS);
  return args?.at(-1);
};

describe('Pi host login client', () => {
  it('trusts only its own install root below the user home in addition to the host defaults', () => {
    expect(piClient.trustedRoots?.('/Users/fixture')).toEqual(['/Users/fixture/.pi']);
  });
});

describe('Pi host login grant', () => {
  it('pins the dynamically issued consent through the host private-file reader', () => {
    expect(readStore(store())).toEqual({
      account: IDENTITY,
      identity: IDENTITY,
      token: 'synthetic-pi-initial',
      expiresAt: NOW + LIFETIME_MS,
    });
  });

  it.each([
    ['an API key', store({ type: 'api_key' })],
    ['a missing client id', store({ clientId: undefined })],
    ['a malformed access token', store({ access: 'two words' })],
    ['a missing refresh token', store({ refresh: undefined })],
    ['a fractional expiry', store({ expires: 1.5 })],
    ['a missing ChatGPT scope', store({ scopes: ['openid'] })],
    ['missing scopes', store({ scopes: undefined })],
    ['another provider', { anthropic: store().openai }],
    ['a non-object store', 'not a store'],
  ])('rejects %s', (_case, record) => {
    expect(() => readStore(record)).toThrow('The Pi profile has no usable ChatGPT consent.');
  });
});

describe('Pi host login token', () => {
  it('asks for the normal minimum lifetime without a requested rotation', () => {
    const calls: Array<ReadonlyArray<string>> = [];
    expect(piClient.resolveToken(request({}, calls))).toBe('synthetic-pi-bearer');
    expect(calls).toHaveLength(1);
    expect(minimumOf(calls[0])).toBe(NORMAL_MINIMUM);
  });

  it('forces a rotation by asking for more than the current remaining lifetime', () => {
    const calls: Array<ReadonlyArray<string>> = [];
    piClient.resolveToken(request({ refresh: true }, calls));
    expect(minimumOf(calls[0])).toBe(`${LIFETIME_MS + 1000}ms`);
  });

  it('never asks for less than the normal minimum when forcing a rotation', () => {
    const calls: Array<ReadonlyArray<string>> = [];
    piClient.resolveToken(request({ refresh: true, now: BEFORE.expiresAt + LIFETIME_MS }, calls));
    expect(minimumOf(calls[0])).toBe(NORMAL_MINIMUM);
  });

  it('rejects output that is not a single bearer', () => {
    const noisy = request({ capture: () => 'first second\n' });
    expect(() => piClient.resolveToken(noisy)).toThrow('no usable ChatGPT consent');
  });

  it('exports a just-rotated token if the forced minimum exceeded the renewed lifetime', () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const rotated = request({
      refresh: true,
      capture: (args) => {
        calls.push(args);
        if (args.at(-1) === NORMAL_MINIMUM) {
          return 'synthetic-pi-rotated';
        }

        throw new Error('The rotated token did not meet the forced minimum.');
      },
      readPrivateJson: () => store({ access: 'synthetic-pi-rotated' }),
    });
    expect(piClient.resolveToken(rotated)).toBe('synthetic-pi-rotated');
    expect(calls.map(minimumOf)).toEqual([`${LIFETIME_MS + 1000}ms`, NORMAL_MINIMUM]);
  });

  it('rethrows the native failure when a forced rotation left the token unchanged', () => {
    const failure = new Error('Native pi could not read or refresh this login.');
    const unchanged = request({
      refresh: true,
      capture: () => {
        throw failure;
      },
      readPrivateJson: () => store(),
    });
    expect(() => piClient.resolveToken(unchanged)).toThrow(failure);
  });

  it('rejects a forced rotation that replaced the consent', () => {
    const replaced = request({
      refresh: true,
      capture: () => {
        throw new Error('Native pi could not read or refresh this login.');
      },
      readPrivateJson: () => store({ clientId: 'replacement-client', access: 'other-token' }),
    });
    expect(() => piClient.resolveToken(replaced)).toThrow(HostGrantRejectedError);
  });

  it.each([
    ['a revoked grant during a rotation', true, new HostGrantRejectedError('revoked')],
    ['any failure without a rotation', false, new Error('Native pi failed.')],
  ])('rethrows %s without re-reading the store', (_case, refresh, failure) => {
    const failing = request({
      refresh,
      capture: () => {
        throw failure;
      },
    });
    expect(() => piClient.resolveToken(failing)).toThrow(failure);
  });
});
