import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { ArgumentSpec } from '../flags.ts';

import { requireAgent } from '../../agents.ts';
import { readAuthConfig } from '../../auth/config.ts';
import { LOCK } from '../../lock.fixture.ts';
import { flag, parseArgs } from '../flags.ts';
import { UsageError } from '../usage-error.ts';
import {
  ACCESS_FLAG,
  CHECKOUT_FLAG,
  FROM_FLAG,
  MODE_FLAG,
  PROFILE_FLAG,
  PROVIDER_FLAG,
  REPO_FLAG,
} from './auth-flags.ts';
import { runAuthConnectors, runAuthLogin, runAuthSet, selectMode } from './configure.ts';

const codex = requireAgent('codex');
const claude = requireAgent('claude');
const SPEC: ArgumentSpec = {
  command: 'auth set',
  flags: [
    PROVIDER_FLAG,
    MODE_FLAG,
    ACCESS_FLAG,
    FROM_FLAG,
    PROFILE_FLAG,
    REPO_FLAG,
    CHECKOUT_FLAG,
    flag('--json', 'JSON.'),
  ],
};
const set = (subject: 'github' | typeof codex, argv: Array<string>): void =>
  runAuthSet(subject, parseArgs(argv, SPEC), LOCK);
const login = (argv: Array<string>): void => runAuthLogin(codex, parseArgs(argv, SPEC), LOCK);

describe('selectMode', () => {
  it('asks for --access when one provider offers a mode through several routes', () => {
    const selection = { provider: 'openai', mode: 'device', access: undefined };
    expect(() => selectMode(codex, selection, 'set')).toThrow(
      'codex openai/device is available with more than one access route. ' +
        'Choose --access masked|global|local.',
    );
    expect(() => selectMode(codex, { ...selection, provider: undefined }, 'set')).toThrow(
      'Choose --access',
    );
  });

  it('selects the route named by --access, and the host login for abx auth login', () => {
    const selection = { provider: 'openai', mode: 'device' };
    expect(selectMode(codex, { ...selection, access: 'masked' }, 'set').kind).toBe('host-login');
    expect(selectMode(codex, { ...selection, access: 'local' }, 'set').kind).toBe('native-login');
    expect(selectMode(codex, { ...selection, access: undefined }, 'login').kind).toBe('host-login');
  });

  it('narrows to the host-managed login when a profile is selected', () => {
    const selection = { provider: 'openai', mode: 'device', access: undefined };
    expect(selectMode(codex, selection, 'profile').kind).toBe('host-login');
    const apiKey = { provider: 'anthropic', mode: 'api-key', access: undefined };
    expect(() => selectMode(claude, apiKey, 'profile')).toThrow('--profile selects a host-managed');
  });

  it("uses the agent's default mode when --mode is omitted", () => {
    const omitted = { provider: undefined, mode: undefined, access: undefined };
    expect(selectMode(claude, omitted, 'set').mode).toBe('oauth-token');
    expect(selectMode(codex, omitted, 'set').mode).toBe('api-key');
    expect(() => selectMode(requireAgent('cursor'), omitted, 'set')).toThrow(
      'No available cursor mode',
    );
  });

  it('names the status command when nothing matches', () => {
    const selection = { provider: 'nobody', mode: 'device', access: undefined };
    expect(() => selectMode(codex, selection, 'set')).toThrow('abx auth status codex');
  });
});

describe('selectMode access routes', () => {
  it('lets a mode with one route be chosen without --access', () => {
    const selection = { provider: undefined, mode: 'api-key', access: undefined };
    expect(selectMode(claude, selection, 'set').kind).toBe('credential');
  });

  it('filters by access so a credential mode is never offered for local access', () => {
    const selection = { provider: 'anthropic', mode: 'api-key', access: 'local' as const };
    expect(() => selectMode(claude, selection, 'set')).toThrow('abx auth status claude');
  });

  it('never selects an unsupported mode', () => {
    const selection = { provider: 'openai', mode: 'login', access: undefined };
    expect(() => selectMode(codex, selection, 'set')).toThrow('No available codex mode');
  });

  it('refuses abx auth login for a mode without a host login', () => {
    const selection = { provider: 'anthropic', mode: 'api-key', access: undefined };
    expect(() => selectMode(claude, selection, 'login')).toThrow(
      'abx auth login signs into host-managed logins.',
    );
  });
});

// These cases all fail before the command opens the abx home or takes the config lock, so they
// never touch the configured home.
describe('auth configuration commands rejecting options up front', () => {
  it('rejects agent options for the github subject', () => {
    for (const option of ['--provider', '--mode', '--access', '--profile']) {
      const value = option === '--access' ? 'masked' : 'x';
      expect(() => set('github', [option, value])).toThrow(
        'abx auth set github accepts only --repo, --checkout and --from.',
      );
    }
  });

  it('refuses account connectors for an agent without them', () => {
    expect(() => runAuthConnectors(codex, true, LOCK)).toThrow('codex has no account connectors.');
  });

  it('rejects GitHub options for an agent', () => {
    expect(() => set(claude, ['--repo', 'o/r'])).toThrow(
      '--repo and --checkout apply only to abx auth set github.',
    );
    expect(() => set(claude, ['--checkout', '/tmp'])).toThrow(UsageError);
  });

  it('rejects an access other than masked for abx auth login and points at abx auth set', () => {
    for (const access of ['local', 'global']) {
      const argv = ['--provider', 'openai', '--mode', 'device', '--access', access];
      expect(() => login(argv)).toThrow(
        `For ${access} access, use abx auth set codex --access ${access}.`,
      );
      expect(() => login(argv)).toThrow(UsageError);
    }
  });
});

describe('account connectors setting', () => {
  it('turns connectors on and off and keeps them when abx auth set changes the mode', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-connectors-'));
    vi.stubEnv('ABX_HOME', join(home, 'abx'));
    try {
      runAuthConnectors(claude, true, LOCK);
      expect(readAuthConfig().connectors).toEqual(['claude']);

      set(claude, ['--from', 'op://Development/Anthropic/oauth-token']);
      expect(readAuthConfig()).toMatchObject({
        agents: [{ agent: 'claude', provider: 'anthropic', mode: 'oauth-token' }],
        connectors: ['claude'],
      });

      runAuthConnectors(claude, false, LOCK);
      expect(readAuthConfig().connectors).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
