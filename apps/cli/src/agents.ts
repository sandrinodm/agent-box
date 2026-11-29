import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';
import type { AgentSelection, AuthAccess } from '@agent-box/auth';

import { agy } from '@agent-box/agent-agy';
import { claude } from '@agent-box/agent-claude';
import { codex } from '@agent-box/agent-codex';
import { cursor } from '@agent-box/agent-cursor';
import { opencode } from '@agent-box/agent-opencode';
import { pi } from '@agent-box/agent-pi';
import { selectedMode, supportsAccess } from '@agent-box/auth';

/**
 * Ordered credential access routes offered for supported auth modes, from most to least isolated.
 */
const ACCESS_ROUTES = ['masked', 'global', 'local'] as const;

/**
 * Trusted catalog used to resolve the artifacts recorded in a template.
 */
export const AGENTS = [claude, codex, opencode, pi, agy, cursor];

/**
 * Built-ins are linked into the executable and cannot be replaced by checkout files.
 */
export const AGENT_NAMES = AGENTS.map((agent) => agent.id);

/**
 * Returns the built-in adapter for a recognized name.
 */
export const getAgent = (name: string): AgentAdapter | undefined => {
  return AGENTS.find((agent) => agent.id === name);
};

/**
 * Resolves a built-in agent, throwing with the known names if the name is unknown.
 */
export const requireAgent = (name: string): AgentAdapter => {
  const agent = getAgent(name);
  if (!agent) {
    throw new Error(
      `Unknown agent ${JSON.stringify(name)}. Choose from ${AGENT_NAMES.join(', ')}.`,
    );
  }

  return agent;
};

/**
 * Lists offered access routes for a mode, omitting routes for unsupported modes.
 */
export const availableAuthAccess = (mode: AgentAuthMode): Array<AuthAccess> => {
  if (mode.kind === 'unsupported') {
    return [];
  }

  return ACCESS_ROUTES.filter((access) => supportsAccess(mode, access));
};

/**
 * Labels a mode for help and status output. Verification evidence is reported separately.
 */
export const authModeStatus = (mode: AgentAuthMode): 'unsupported' | 'unverified' => {
  return mode.kind === 'unsupported' ? 'unsupported' : 'unverified';
};

/**
 * Resolves a stored selection against its registered agent adapter.
 */
export const storedAuthMode = (entry: AgentSelection): AgentAuthMode =>
  selectedMode(entry, getAgent(entry.agent));

/**
 * Grants authority to the primary adapter plus any additional agents requested with --agents. The
 * primary agent is always first; naming it again is allowed. Throws for an unknown name or one
 * listed twice.
 */
export const selectAgents = (
  primary: string,
  requested: ReadonlyArray<string> | undefined,
): Array<AgentAdapter> => {
  const extra = (requested ?? []).filter((name) => name !== primary);
  const adapters: Array<AgentAdapter> = [];
  for (const name of [primary, ...extra]) {
    const agent = getAgent(name);
    if (agent === undefined) {
      throw new Error(
        `Unknown agent ${JSON.stringify(name)} in --agents. Choose from ${AGENT_NAMES.join(', ')}.`,
      );
    }

    if (adapters.includes(agent)) {
      throw new Error('List each agent only once in --agents.');
    }

    adapters.push(agent);
  }

  return adapters;
};
