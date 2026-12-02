import type { CredentialAdmission, ProviderRuntime } from '@agent-box/auth';

import { resolveCredentialEnvironment, selectCredentialBindings } from '@agent-box/auth';
import { describe, expect, it } from 'vite-plus/test';

import type { AuthConfig } from './config.ts';

import { getAgent, selectAgents } from '../agents.ts';

const AUTH: AuthConfig = {
  agents: [
    { agent: 'claude', provider: 'anthropic', mode: 'api-key', from: 'pass://test/claude' },
    { agent: 'codex', provider: 'openai', mode: 'api-key', from: 'pass://test/codex' },
    { agent: 'pi', provider: 'anthropic', mode: 'api-key', from: 'pass://test/pi' },
  ],
  github: [{ repo: 'test/example', checkout: '/tmp/example', from: 'pass://test/github' }],
  connectors: [],
};

const verified = (): boolean => true;
const unverified = (): boolean => false;
const claudeEvidence: CredentialAdmission = (agent) => agent.id === 'claude';

describe('selectCredentialBindings', () => {
  it('plans only credentials for the explicit grant and never adds GitHub from origin', () => {
    const agents = selectAgents('claude', undefined);
    const bindings = selectCredentialBindings(agents, 'restricted', AUTH.agents, verified);
    expect(bindings.map((binding) => [binding.env, binding.host])).toEqual([
      ['ANTHROPIC_API_KEY', 'api.anthropic.com'],
    ]);
  });

  it('rejects registered but unverified modes and offline credentials', () => {
    const claude = selectAgents('claude', undefined);
    expect(() => selectCredentialBindings(claude, 'restricted', AUTH.agents, unverified)).toThrow(
      'claude authentication is unavailable',
    );
    expect(() => selectCredentialBindings(claude, 'off', AUTH.agents, verified)).toThrow(
      'requires restricted networking',
    );
  });

  it('admits only agents whose evidence check passes', () => {
    const claude = selectAgents('claude', undefined);
    const bindings = selectCredentialBindings(claude, 'restricted', AUTH.agents, claudeEvidence);
    expect(bindings.map((binding) => binding.env)).toEqual(['ANTHROPIC_API_KEY']);

    const codex = selectAgents('codex', undefined);
    expect(() =>
      selectCredentialBindings(codex, 'restricted', AUTH.agents, claudeEvidence),
    ).toThrow('codex authentication is unavailable');
  });

  it('refuses overlapping authority even when multiple agents were explicitly selected', () => {
    const agents = selectAgents('claude', ['claude', 'pi']);
    expect(() => selectCredentialBindings(agents, 'restricted', AUTH.agents, verified)).toThrow(
      'conflicting credential authority',
    );
  });
});

describe('resolveCredentialEnvironment', () => {
  it('resolves only the selected credentials through the provider runtime', () => {
    const codex = getAgent('codex');
    if (codex === undefined) {
      throw new Error('Missing Codex adapter');
    }

    const bindings = selectCredentialBindings([codex], 'restricted', AUTH.agents, verified);
    const calls: Array<Array<string>> = [];
    const runtime: ProviderRuntime = {
      platform: 'darwin',
      capture: ({ args }) => {
        calls.push(args);
        return 'dummy-token\n';
      },
      prompt: () => {
        throw new Error('Unexpected credential store prompt');
      },
    };
    expect(calls).toEqual([]);
    expect(resolveCredentialEnvironment(bindings, { runtime })).toEqual({
      OPENAI_API_KEY: 'dummy-token',
    });
    expect(calls).toEqual([['show', '--', 'test/codex']]);
  });
});
