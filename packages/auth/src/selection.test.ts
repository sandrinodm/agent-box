import type { AgentAdapter, AgentAuthMode, HostLoginClient } from '@agent-box/agent-api';

import { describe, expect, it } from 'vite-plus/test';

import type { AgentSelection } from './selection.ts';

import { AuthError } from './errors.ts';
import {
  baseEnvironment,
  guestEnvironment,
  loginReference,
  parseAccess,
  parseLoginReference,
  selectedMode,
  selectionAccess,
  supportsAccess,
  validateProfileName,
} from './selection.ts';

const unexpected = (): never => {
  throw new Error('Unexpected native host client call.');
};

const CLIENT: HostLoginClient = {
  agent: 'codex',
  label: 'Codex',
  loginArgs: [],
  environment: () => ({}),
  versionOutput: (version) => version,
  readGrant: unexpected,
  resolveToken: unexpected,
  refreshOnDemand: true,
};

const MODE = {
  kind: 'host-login' as const,
  client: CLIENT,
  provider: 'openai',
  mode: 'chatgpt',
  detail: 'Test fixture.',
  credential: { name: 'codex', env: 'TEST_TOKEN', host: 'example.org' },
};

describe('parseLoginReference', () => {
  it('reads a well-formed reference', () => {
    expect(parseLoginReference(MODE, 'host-login://codex/default/team%40example')).toEqual({
      client: 'codex',
      profile: 'default',
      account: 'team@example',
    });
  });

  it('reports a malformed percent escape as an invalid reference', () => {
    expect(() => parseLoginReference(MODE, 'host-login://codex/default/%')).toThrow(
      'Invalid host login reference.',
    );
  });
});

const CREDENTIAL: AgentAuthMode = {
  kind: 'credential',
  provider: 'anthropic',
  mode: 'api-key',
  detail: 'Test fixture.',
  credential: { name: 'anthropic', env: 'KEY', host: 'example.org' },
  environment: { FROM_MODE: '1' },
};
const LOGIN: AgentAuthMode = {
  ...MODE,
  loginEnvironment: (login) => ({ ACCOUNT: `${login.profile}:${login.account}` }),
};
const NATIVE: AgentAuthMode = {
  kind: 'native-login',
  provider: 'openai',
  mode: 'device',
  detail: 'Test fixture.',
  hosts: ['example.org'],
  guestProfile: { directory: '.x', file: 'auth.json', format: 'opaque' },
  environment: { FROM_NATIVE: '1' },
};
const NATIVE_WITHOUT_PROFILE: AgentAuthMode = {
  kind: 'native-login',
  provider: 'cursor',
  mode: 'login',
  detail: 'Test fixture.',
  hosts: [],
};
const UNSUPPORTED: AgentAuthMode = {
  kind: 'unsupported',
  provider: 'anthropic',
  mode: 'oauth-token',
  detail: 'Test fixture.',
};
const ADAPTER: AgentAdapter = {
  id: 'claude',
  hosts: [],
  environment: { BASE: 'base' },
  authModes: [CREDENTIAL, NATIVE, NATIVE_WITHOUT_PROFILE, UNSUPPORTED, LOGIN],
  install: {
    version: '0.0.0-test',
    arm64: {
      kind: 'tarball',
      host: 'example.org',
      url: 'https://example.org/claude.tgz',
      hash: 'sha256',
      digest: '0'.repeat(64),
      member: 'claude',
    },
  },
  launch: () => [],
};

const selection = (overrides: Partial<AgentSelection>): AgentSelection => ({
  agent: 'claude',
  provider: 'anthropic',
  mode: 'api-key',
  from: 'op://vault/item/field',
  ...overrides,
});

describe('parseAccess', () => {
  it('accepts the three access routes', () => {
    for (const access of ['masked', 'global', 'local'] as const) {
      expect(parseAccess(access)).toBe(access);
    }
  });

  it('rejects anything else with a stable code', () => {
    for (const value of ['', 'Masked', 'all', 'masked ']) {
      let failure: unknown;
      try {
        parseAccess(value);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(AuthError);
      expect(failure).toMatchObject({ code: 'invalid-access' });
    }
  });
});

describe('selectionAccess', () => {
  it('derives the route from the stored source', () => {
    expect(selectionAccess('native://global')).toBe('global');
    expect(selectionAccess('native://guest')).toBe('local');
    expect(selectionAccess('op://vault/item/field')).toBe('masked');
    expect(selectionAccess('host-login://codex/default/ws')).toBe('masked');
    expect(selectionAccess('native://other')).toBe('masked');
  });
});

describe('supportsAccess', () => {
  it('limits host-held credentials and logins to masked access', () => {
    for (const mode of [CREDENTIAL, UNSUPPORTED, LOGIN]) {
      expect(supportsAccess(mode, 'masked')).toBe(true);
      expect(supportsAccess(mode, 'global')).toBe(false);
      expect(supportsAccess(mode, 'local')).toBe(false);
    }
  });

  it('offers a native login locally, and globally only with a guest profile', () => {
    expect(supportsAccess(NATIVE, 'masked')).toBe(false);
    expect(supportsAccess(NATIVE, 'local')).toBe(true);
    expect(supportsAccess(NATIVE, 'global')).toBe(true);
    expect(supportsAccess(NATIVE_WITHOUT_PROFILE, 'local')).toBe(true);
    expect(supportsAccess(NATIVE_WITHOUT_PROFILE, 'global')).toBe(false);
  });
});

describe('validateProfileName', () => {
  it('accepts lowercase names up to 64 characters', () => {
    for (const name of ['default', 'a', '0', 'work_2-b', 'a'.repeat(64)]) {
      expect(validateProfileName(name)).toBe(name);
    }
  });

  it('rejects names that could escape a path or confuse a reference', () => {
    for (const name of ['', 'Work', '-work', '_work', 'a b', 'a/b', '..', 'a.b', 'a'.repeat(65)]) {
      expect(() => validateProfileName(name)).toThrow('Profile names must start with');
    }
  });
});

describe('loginReference', () => {
  it('builds a reference that parseLoginReference reads back', () => {
    const login = { client: 'codex' as const, profile: 'work', account: 'team@example' };
    const reference = loginReference(login);
    expect(reference).toBe('host-login://codex/work/team%40example');
    expect(parseLoginReference(MODE, reference)).toEqual(login);
  });

  it('rejects an invalid profile or account', () => {
    const base = { client: 'codex' as const, profile: 'work', account: 'team' };
    expect(() => loginReference({ ...base, profile: 'Work' })).toThrow(
      'Invalid host login profile or account.',
    );
    expect(() => loginReference({ ...base, account: 'a/b' })).toThrow(
      'Invalid host login profile or account.',
    );
    expect(() => loginReference({ ...base, account: '' })).toThrow(
      'Invalid host login profile or account.',
    );
  });
});

describe('parseLoginReference rejections', () => {
  it.each<readonly [string, string, string]>([
    ['another scheme', 'op://vault/item/field', 'Expected a host login reference'],
    ['another client', 'host-login://pi/default/team', 'Expected a host login reference'],
    ['a missing profile', 'host-login://codex', 'Expected a host login reference'],
    ['a missing account', 'host-login://codex/default', 'Expected a host login reference'],
    [
      'an extra segment',
      'host-login://codex/default/team/extra',
      'Expected a host login reference',
    ],
    ['an uppercase profile', 'host-login://codex/Default/team', 'Invalid host login profile'],
    [
      'an unencoded reserved character',
      'host-login://codex/default/te%2Fam',
      'Invalid host login profile',
    ],
    [
      'a non-canonical encoding',
      'host-login://codex/default/te%61m',
      'Invalid host login reference.',
    ],
  ])('rejects %s', (_name, reference, message) => {
    expect(() => parseLoginReference(MODE, reference)).toThrow(message);
  });

  it('rejects a mode that is not a host login', () => {
    expect(() => parseLoginReference(CREDENTIAL, 'host-login://codex/default/team')).toThrow(
      'Expected a host login reference',
    );
  });
});

describe('selectedMode', () => {
  it('returns the mode a stored selection names', () => {
    expect(selectedMode(selection({}), ADAPTER)).toBe(CREDENTIAL);
    expect(
      selectedMode(
        selection({ provider: 'openai', mode: 'device', from: 'native://guest' }),
        ADAPTER,
      ),
    ).toBe(NATIVE);
  });

  it('distinguishes the same mode by its access route', () => {
    const entry = selection({ provider: 'openai', mode: 'device', from: 'op://vault/item/field' });
    expect(() => selectedMode(entry, ADAPTER)).toThrow('Unrecognized stored agent auth mode.');
  });

  it('rejects a stored selection for another agent or an unknown mode', () => {
    expect(() => selectedMode(selection({ agent: 'codex' }), ADAPTER)).toThrow(
      'Unrecognized stored agent auth mode.',
    );
    expect(() => selectedMode(selection({ mode: 'missing' }), ADAPTER)).toThrow(
      'Unrecognized stored agent auth mode.',
    );
    expect(() => selectedMode(selection({}), undefined)).toThrow(
      'Unrecognized stored agent auth mode.',
    );
  });

  it('validates the stored source against the mode', () => {
    expect(() => selectedMode(selection({ from: 'not-a-reference' }), ADAPTER)).toThrow(
      'Invalid secret reference.',
    );
    const login = selection({ provider: 'openai', mode: 'chatgpt', from: 'op://v/i/f' });
    expect(() => selectedMode(login, ADAPTER)).toThrow('Expected a host login reference');
    const mismatched = selection({
      provider: 'openai',
      mode: 'chatgpt',
      from: 'host-login://pi/default/team',
    });
    expect(() => selectedMode(mismatched, ADAPTER)).toThrow(
      'Expected a host login reference for the selected agent.',
    );
    expect(selectedMode({ ...mismatched, from: 'host-login://codex/default/team' }, ADAPTER)).toBe(
      LOGIN,
    );
  });
});

describe('guestEnvironment', () => {
  it('gives an unsupported mode only the agent environment', () => {
    expect(guestEnvironment(ADAPTER, UNSUPPORTED, selection({}))).toEqual({ BASE: 'base' });
  });

  it('adds the mode environment for credentials and native logins', () => {
    expect(guestEnvironment(ADAPTER, CREDENTIAL, selection({}))).toEqual({
      BASE: 'base',
      FROM_MODE: '1',
    });
    expect(guestEnvironment(ADAPTER, NATIVE, selection({ from: 'native://guest' }))).toEqual({
      BASE: 'base',
      FROM_NATIVE: '1',
    });
  });

  it('adds the account variables of a host login, derived from the saved reference', () => {
    const entry = selection({
      provider: 'openai',
      mode: 'chatgpt',
      from: 'host-login://codex/work/team',
    });
    expect(guestEnvironment(ADAPTER, LOGIN, entry)).toEqual({
      BASE: 'base',
      ACCOUNT: 'work:team',
    });
  });

  it('returns a copy so callers cannot change the adapter environment', () => {
    const environment = guestEnvironment(ADAPTER, UNSUPPORTED, selection({}));
    environment.EXTRA = 'x';
    expect(ADAPTER.environment).toEqual({ BASE: 'base' });
  });
});

describe('account connectors', () => {
  const WITH_CONNECTORS: AgentAdapter = {
    ...ADAPTER,
    connectors: {
      detail: 'Test fixture.',
      modes: [NATIVE.mode],
      hosts: ['connectors.example.org'],
      disabledEnvironment: { CONNECTORS: 'false' },
    },
  };
  const native = selection({ from: 'native://guest' });

  it('keeps connectors unloaded unless they are on for a mode that can use them', () => {
    expect(guestEnvironment(WITH_CONNECTORS, NATIVE, native)).toEqual({
      BASE: 'base',
      CONNECTORS: 'false',
      FROM_NATIVE: '1',
    });
    expect(guestEnvironment(WITH_CONNECTORS, CREDENTIAL, selection({}), true)).toEqual({
      BASE: 'base',
      CONNECTORS: 'false',
      FROM_MODE: '1',
    });
    expect(baseEnvironment(WITH_CONNECTORS)).toEqual({ BASE: 'base', CONNECTORS: 'false' });
  });

  it('drops the disabling environment when they take effect', () => {
    expect(guestEnvironment(WITH_CONNECTORS, NATIVE, native, true)).toEqual({
      BASE: 'base',
      FROM_NATIVE: '1',
    });
  });

  it('changes nothing for an agent without connectors', () => {
    expect(baseEnvironment(ADAPTER)).toEqual({ BASE: 'base' });
    expect(guestEnvironment(ADAPTER, NATIVE, native, true)).toEqual({
      BASE: 'base',
      FROM_NATIVE: '1',
    });
  });
});
