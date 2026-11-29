import { GUEST_CLI_PATH } from '@agent-box/guest';
import { describe, expect, it } from 'vite-plus/test';

import {
  AGENT_NAMES,
  authModeStatus,
  availableAuthAccess,
  requireAgent,
  selectAgents,
} from './agents.ts';

const AGENTS = AGENT_NAMES.map(requireAgent);
const CONVERSATION = '5ed96777-8294-47ca-83d8-036f78106afb';
const ids = (requested?: Array<string>) =>
  selectAgents('claude', requested).map((agent) => agent.id);

describe('selectAgents', () => {
  it('always includes the launched agent first and adds the requested ones', () => {
    expect(ids()).toEqual(['claude']);
    expect(ids(['codex'])).toEqual(['claude', 'codex']);
    expect(ids(['codex', 'claude'])).toEqual(['claude', 'codex']);
    expect(() => ids(['codex', 'codex'])).toThrow('List each agent only once');
    expect(() => ids(['nope'])).toThrow('Unknown agent "nope" in --agents.');
  });
});

describe('built-in agent adapters', () => {
  it('bounds every guest script with timeout', () => {
    const commands = AGENTS.flatMap((agent) => {
      const prepared = agent.authModes.flatMap((mode) =>
        mode.kind === 'unsupported' || mode.prepareGuest === undefined ? [] : [mode.prepareGuest],
      );
      const probe = agent.conversationProbe?.(CONVERSATION);
      return probe === undefined ? prepared : [...prepared, probe];
    });
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(command[0]).toBe('timeout');
      expect(command).toContain('node');
      expect(command).toContain(GUEST_CLI_PATH);
    }
  });

  it('offers no access route for unsupported modes and labels the rest unverified', () => {
    const modes = AGENTS.flatMap((agent) => agent.authModes);
    const unsupported = modes.filter((mode) => mode.kind === 'unsupported');
    const supported = modes.filter((mode) => mode.kind !== 'unsupported');
    for (const mode of unsupported) {
      expect(authModeStatus(mode)).toBe('unsupported');
      expect(availableAuthAccess(mode)).toEqual([]);
    }

    for (const mode of supported) {
      expect(authModeStatus(mode)).toBe('unverified');
      expect(availableAuthAccess(mode).length).toBeGreaterThan(0);
    }
  });

  it('gives every host credential mode a probe', () => {
    for (const agent of AGENTS) {
      for (const mode of agent.authModes) {
        if (mode.kind !== 'credential' && mode.kind !== 'host-login') {
          continue;
        }

        expect(mode.probe).toBeDefined();
      }
    }
  });

  it('keys each host login by its own agent with at most one host-login mode per agent', () => {
    const owners = AGENTS.flatMap((agent) =>
      agent.authModes.flatMap((mode) =>
        mode.kind === 'host-login' ? [[agent.id, mode.client.agent]] : [],
      ),
    );
    expect(owners).toEqual([
      ['codex', 'codex'],
      ['opencode', 'opencode'],
      ['pi', 'pi'],
    ]);
  });
});
