import { loginReference } from '@agent-box/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { AuthConfig } from '../../auth/config.ts';

import { AGENT_NAMES, requireAgent } from '../../agents.ts';
import { authStatusJson, printAuthStatus, showGitHubStatus } from './status.ts';

const NO_CONFIG: AuthConfig = { agents: [], github: [], connectors: [] };
const codex = requireAgent('codex');
const claude = requireAgent('claude');
const cursor = requireAgent('cursor');

const statusOf = (config: AuthConfig, subject?: Parameters<typeof authStatusJson>[1]) =>
  authStatusJson(config, subject, undefined);

const hostLogin = (profile: string): string =>
  loginReference({ client: 'codex', profile, account: 'workspace-1' });

const isOpenAIKey = (mode: { provider: string; mode: string }): boolean =>
  mode.provider === 'openai' && mode.mode === 'api-key';

describe('authStatusJson', () => {
  it('lists every built-in agent and the GitHub summary without a subject', () => {
    const document = statusOf(NO_CONFIG);
    expect(document.agents.map((agent) => agent.name)).toEqual([...AGENT_NAMES]);
    expect(document.github).toEqual({
      status: 'unverified',
      credentialBinding: false,
      mappings: 0,
    });
  });

  it('limits the document to one agent and drops the GitHub summary', () => {
    const document = statusOf(NO_CONFIG, claude);
    expect(document.agents.map((agent) => agent.name)).toEqual(['claude']);
    expect(document.github).toBeNull();
  });

  it('reports only GitHub, with its mapping count, for the github subject', () => {
    const config = {
      agents: [],
      github: [
        { repo: 'o/a', checkout: '/work/a', from: 'op://v/i/f' },
        { repo: 'o/b', checkout: '/work/b', from: 'op://v/i/g' },
      ],
      connectors: [],
    };
    expect(statusOf(config, 'github')).toEqual({
      agents: [],
      github: { status: 'unverified', credentialBinding: false, mappings: 2 },
    });
  });

  it('reports an unsupported mode as one row without access', () => {
    const { modes } = statusOf(NO_CONFIG, codex).agents[0] ?? { modes: [] };
    const unsupported = modes.filter((mode) => mode.kind === 'unsupported');
    expect(unsupported.length).toBeGreaterThan(0);
    for (const mode of unsupported) {
      expect(mode.access).toBeNull();
      expect(mode.status).toBe('unsupported');
      expect(mode.configured).toBe(false);
      expect(mode.description.length).toBeGreaterThan(0);
    }
  });

  it('expands a mode into one row per access route it supports', () => {
    const { modes } = statusOf(NO_CONFIG, codex).agents[0] ?? { modes: [] };
    const device = modes.filter((mode) => mode.provider === 'openai' && mode.mode === 'device');
    expect(device.map((mode) => [mode.kind, mode.access])).toEqual([
      ['host-login', 'masked'],
      ['native-login', 'global'],
      ['native-login', 'local'],
    ]);
  });

  it('marks global access experimental and the others unverified without image evidence', () => {
    const { modes } = statusOf(NO_CONFIG, codex).agents[0] ?? { modes: [] };
    const supported = modes.filter((mode) => mode.access !== null);
    expect(supported.length).toBeGreaterThan(0);
    for (const mode of supported) {
      expect(mode.status).toBe(mode.access === 'global' ? 'experimental' : 'unverified');
    }
  });

  it.each([
    ['pi', 'Uses a host-managed API key scoped to the OpenAI API.'],
    ['opencode', 'Uses a host-managed API key with a separate OpenCode setup for this provider.'],
  ] as const)(
    'reports the current streaming evidence in the %s API-key description',
    (name, modeDescription) => {
      const agent = requireAgent(name);
      const [unverified] = statusOf(NO_CONFIG, agent).agents;
      const [verified] = authStatusJson(NO_CONFIG, agent, () => true).agents;
      expect(unverified?.modes.find(isOpenAIKey)).toMatchObject({
        status: 'unverified',
        description: modeDescription,
      });
      expect(verified?.modes.find(isOpenAIKey)).toMatchObject({
        status: 'verified',
        description: 'Streaming was verified for the active template.',
      });
    },
  );

  it('reports nothing as configured for an agent without a saved choice', () => {
    const { agents } = statusOf(NO_CONFIG);
    for (const agent of agents) {
      expect(agent.configured).toBeNull();
      expect(agent.modes.every((mode) => !mode.configured)).toBe(true);
    }
  });

  it('marks only the saved provider, mode and access route as configured', () => {
    const config = {
      agents: [
        { agent: 'cursor' as const, provider: 'cursor', mode: 'login', from: 'native://guest' },
      ],
      github: [],
      connectors: [],
    };
    const [agent] = statusOf(config, cursor).agents;
    expect(agent?.configured).toEqual({
      provider: 'cursor',
      mode: 'login',
      access: 'local',
      profile: null,
    });
    const configured = agent?.modes.filter((mode) => mode.configured) ?? [];
    expect(configured.map((mode) => [mode.kind, mode.access])).toEqual([['native-login', 'local']]);
  });

  it('reports a saved guest-native login of a mode that also has a host login', () => {
    const config = {
      agents: [
        { agent: 'codex' as const, provider: 'openai', mode: 'device', from: 'native://guest' },
      ],
      github: [],
      connectors: [],
    };
    expect(statusOf(config, codex).agents[0]?.configured).toEqual({
      provider: 'openai',
      mode: 'device',
      access: 'local',
      profile: null,
    });
  });

  it('names the host profile of a saved host-managed login', () => {
    const config = {
      agents: [
        { agent: 'codex' as const, provider: 'openai', mode: 'device', from: hostLogin('work') },
      ],
      github: [],
      connectors: [],
    };
    const [agent] = statusOf(config, codex).agents;
    expect(agent?.configured).toEqual({
      provider: 'openai',
      mode: 'device',
      access: 'masked',
      profile: 'work',
    });
    const configured = agent?.modes.filter((mode) => mode.configured) ?? [];
    expect(configured.map((mode) => mode.kind)).toEqual(['host-login']);
  });

  it('ignores the saved choice of another agent', () => {
    const config = {
      agents: [
        { agent: 'claude' as const, provider: 'anthropic', mode: 'api-key', from: 'op://v/i/f' },
      ],
      github: [],
      connectors: [],
    };
    expect(statusOf(config, codex).agents[0]?.configured).toBeNull();
    expect(statusOf(config, claude).agents[0]?.configured?.access).toBe('masked');
  });
});

describe('printAuthStatus', () => {
  let lines: Array<string>;
  let restoreLog: (() => void) | undefined;

  beforeEach(() => {
    lines = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...parts: Array<unknown>) => {
      lines.push(parts.join(' '));
    });
    restoreLog = () => log.mockRestore();
  });

  afterEach(() => {
    restoreLog?.();
  });

  const printed = (): string => lines.join('\n');

  it('prints a section for every agent and the GitHub summary without a subject', () => {
    printAuthStatus(NO_CONFIG, undefined, undefined);
    for (const name of AGENT_NAMES) {
      expect(printed()).toContain(name);
    }

    expect(printed()).toMatch(/0 explicit repository mapping/u);
  });

  it('prints only the requested agent', () => {
    printAuthStatus(NO_CONFIG, claude, undefined);
    expect(printed()).toContain('anthropic');
    expect(printed()).not.toContain('openai');
    expect(printed()).not.toMatch(/explicit repository mapping/u);
  });

  it('prints only GitHub for the github subject, counting the mappings', () => {
    const config = {
      agents: [],
      github: [{ repo: 'o/a', checkout: '/work/a', from: 'op://v/i/f' }],
      connectors: [],
    };
    printAuthStatus(config, 'github', undefined);
    expect(printed()).toMatch(/1 explicit repository mapping/u);
    expect(printed()).not.toContain('anthropic');
  });

  it('marks the saved choice as configured and shows the host profile', () => {
    const config = {
      agents: [
        { agent: 'codex' as const, provider: 'openai', mode: 'device', from: hostLogin('work') },
      ],
      github: [],
      connectors: [],
    };
    printAuthStatus(config, codex, undefined);
    expect(printed()).toContain('(configured, host profile work)');
  });

  it('shows the same count wording for the GitHub page', () => {
    showGitHubStatus(NO_CONFIG);
    expect(printed()).toMatch(/0 explicit repository mapping/u);
  });
});
