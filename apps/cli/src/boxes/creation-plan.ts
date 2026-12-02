import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';
import type { AgentSelection, AuthAccess, CredentialBinding } from '@agent-box/auth';
import type { VerifiedImage } from '@agent-box/images';
import type { NetworkMode } from '@agent-box/network';

import { connectorsActive } from '@agent-box/agent-api';
import { selectCredentialBindings, selectedMode } from '@agent-box/auth';
import { readVerifiedImage } from '@agent-box/images';
import { networkPolicy } from '@agent-box/network';

import type { BoxContext } from './host.ts';
import type { Box, PlannedBox } from './state.ts';

import { AGENTS, getAgent, selectAgents } from '../agents.ts';
import { readAuthConfig } from '../auth/config.ts';
import { CliError } from '../output/cli-error.ts';
import { notice } from '../output/terminal.ts';
import { assertBoxAccess, selectBoxAccess } from './credentials/box-access.ts';
import { authVerified } from './credentials/box-credentials.ts';
import { assertGuestProfile } from './credentials/guest-profile.ts';
import { newBox } from './state.ts';

/**
 * Launch selections that become fixed when a box is created.
 */
export type CreateOptions = {
  /**
   * Optional shared guest login profile name requested for the box. Requires restricted networking
   * when set.
   */
  loginProfile?: string | undefined;

  /**
   * Explicit host authentication access override (`api-key`, `login`, etc.). Requires restricted
   * networking when set.
   */
  access?: AuthAccess | undefined;

  /**
   * Explicit `--connectors` (true) or `--no-connectors` (false) for the primary agent, or
   * `undefined` to use the saved `abx auth connectors` setting.
   */
  connectors?: boolean | undefined;

  /**
   * Requested network egress mode (`off` or `restricted`), or `undefined` to infer from whether any
   * allowed hosts or agent endpoints apply.
   */
  mode: NetworkMode | undefined;

  /**
   * Extra hostnames explicitly allowed by the user via `--allow` beyond agent-required endpoints.
   */
  allowedHosts: Array<string>;

  /**
   * Explicit list of agent IDs granted authority in this box, or `undefined` to derive from
   * `primary`.
   */
  agents: Array<string> | undefined;

  /**
   * Primary agent being launched, if any; included in the box's agent set and checked against
   * existing box authority on reopen.
   */
  primary: AgentAdapter | undefined;
};

/**
 * Planned box state and verified base template resolved before any box directory or VM is created.
 */
export type BoxPlan = {
  /**
   * New box state ready to claim a directory and persist as `box.json`.
   */
  box: PlannedBox;

  /**
   * Verified base image template the box's VM will be created from.
   */
  template: VerifiedImage;
};

/**
 * Resolves the template, allowed egress, and credential selections for a new box.
 */
export const planBox = (ctx: BoxContext, name: string, options: CreateOptions): BoxPlan => {
  const template = readVerifiedImage(ctx.home, AGENTS, ctx.target);
  const agents = requestedAgents(options);
  if (options.mode === 'off' && (options.access || options.loginProfile)) {
    throw new Error('Explicit authentication requires restricted networking.');
  }

  // A box without agents needs no saved settings, so a broken config cannot block a shell.
  const config = agents.length > 0 ? readAuthConfig() : undefined;
  const entries =
    config && options.mode !== 'off'
      ? config.agents.filter((entry) => agents.some((agent) => agent.id === entry.agent))
      : [];
  const { auth, profile } = selectBoxAccess(entries, options, ctx);
  const connectors = boxConnectors(agents, options, config?.connectors ?? []);
  const configured = selectCredentialBindings(
    agents,
    'restricted',
    auth,
    authVerified(ctx, template.id),
  );
  const endpoints = allowedAgentHosts(agents, auth, configured, connectors);
  const hosts =
    options.mode === 'off' ? options.allowedHosts : [...endpoints, ...options.allowedHosts];
  const mode = options.mode ?? (hosts.length > 0 ? 'restricted' : 'off');
  const network = networkPolicy(mode, hosts);
  const bindings = configured.map((binding) => ({
    name: binding.name,
    env: binding.env,
    host: binding.host,
  }));
  const box = newBox({
    workspaceId: ctx.workspaceId,
    name,
    workspacePath: workspacePath(ctx),
    base: ctx.repo?.base ?? null,
    template: template.id,
    network,
    agents: agents.map((agent) => agent.id),
    bindings,
    loginProfile: profile,
    connectors,
    auth,
  });
  assertGuestProfile(box);
  return { box, template };
};

/**
 * The folder a new box records as its workspace: the repository root or the scratch directory.
 */
const workspacePath = (ctx: BoxContext): string => {
  const path = ctx.repo?.root ?? ctx.directory;
  if (path === undefined) {
    throw new Error('A scratch workspace has no directory.');
  }

  return path;
};

/**
 * Rejects attempts to override an existing box's fixed authority or agent selection. Creation
 * options that repeat the recorded values are accepted, so a launch can confirm a box's policy:
 * `--net` must equal the recorded mode, `--agents` (with the launched agent) the recorded agent
 * set, and every `--allow` host must be among the recorded allowed hosts, which also hold the
 * agents' endpoints. Throws `fixed-option` otherwise.
 */
export const checkFixedOptions = (box: Box, options: CreateOptions): void => {
  if (!matchesNetwork(box, options) || !matchesAgents(box, options)) {
    throw new CliError(
      'fixed-option',
      'Network and agent selection are fixed when a box is created.',
      {
        hint: `Omit them, repeat the recorded values (see abx ls ${box.name} --json), or create a new named box.`,
      },
    );
  }

  assertBoxAccess(box, options);
  assertConnectors(box, options);

  const agent = options.primary?.id;
  if (agent && !box.agents.includes(agent)) {
    throw new CliError(
      'fixed-option',
      `Box ${box.name} does not grant authority to ${agent}. Create a new named box.`,
    );
  }

  for (const name of box.agents) {
    if (!getAgent(name)) {
      throw new Error('The box state references an unavailable agent.');
    }
  }
};

/**
 * Whether the requested network mode and allowed hosts agree with the box's recorded policy.
 */
const matchesNetwork = (box: Box, options: CreateOptions): boolean => {
  if (options.mode !== undefined && options.mode !== box.network.mode) {
    return false;
  }

  if (options.allowedHosts.length === 0) {
    return true;
  }

  const recorded = new Set(box.network.hosts);
  try {
    const requested = networkPolicy('restricted', options.allowedHosts).hosts;
    return requested.every((host) => recorded.has(host));
  } catch {
    return false;
  }
};

/**
 * Whether an explicit `--agents` selection, with the launched agent, names exactly the box's
 * agents.
 */
const matchesAgents = (box: Box, options: CreateOptions): boolean => {
  if (options.agents === undefined) {
    return true;
  }

  const requested: ReadonlySet<string> = new Set(requestedAgents(options).map((agent) => agent.id));
  return requested.size === box.agents.length && box.agents.every((name) => requested.has(name));
};

/**
 * Resolves the ordered list of agent adapters requested for a box from `primary` and `agents`.
 * Returns an empty list for a plain shell box with no agents.
 */
const requestedAgents = (options: CreateOptions): Array<AgentAdapter> => {
  if (options.primary) {
    return selectAgents(options.primary.id, options.agents);
  }

  if (options.agents && options.agents.length > 0) {
    const primary = options.agents[0];
    if (primary) {
      return selectAgents(primary, options.agents);
    }
  }

  return [];
};

/**
 * Lists the agents of a new box whose account connectors are on: the explicit flag decides for the
 * primary agent, the saved setting for the others. Throws a usage error when the flag names an
 * agent without connectors, and prints a notice for an agent whose mode cannot load them.
 */
const boxConnectors = (
  agents: ReadonlyArray<AgentAdapter>,
  options: CreateOptions,
  saved: ReadonlyArray<string>,
): Array<string> => {
  const { primary } = options;
  if (options.connectors !== undefined && primary?.connectors === undefined) {
    throw new CliError('usage', `${primary?.id ?? 'This box'} has no account connectors.`);
  }

  return agents.flatMap((agent) => {
    const explicit = agent.id === primary?.id ? options.connectors : undefined;
    const enabled = agent.connectors !== undefined && (explicit ?? saved.includes(agent.id));
    return enabled ? [agent.id] : [];
  });
};

/**
 * Repeated `--connectors` or `--no-connectors` on an existing box must match what it recorded.
 * Throws `fixed-option` otherwise.
 */
const assertConnectors = (box: Box, options: CreateOptions): void => {
  const agent = options.primary?.id;
  if (options.connectors === undefined || agent === undefined) {
    return;
  }

  const recorded = box.connectors?.includes(agent) ?? false;
  if (recorded !== options.connectors) {
    throw new CliError('fixed-option', 'Account connectors are fixed when a box is created.');
  }
};

/**
 * Collects the egress hostnames required by each selected agent based on its resolved auth mode,
 * credential bindings and account connectors.
 */
const allowedAgentHosts = (
  agents: Array<AgentAdapter>,
  auth: Array<AgentSelection>,
  configured: Array<CredentialBinding>,
  connectors: ReadonlyArray<string>,
): Array<string> => {
  return agents.flatMap((agent) => {
    const selection = auth.find((entry) => entry.agent === agent.id);
    const mode = selection && selectedMode(selection, agent);
    const enabled = connectors.includes(agent.id);
    return [...modeHosts(agent, mode, configured), ...connectorHosts(agent, mode, enabled)];
  });
};

/**
 * The endpoints an agent's selected mode needs, or the agent's defaults without a usable mode.
 */
const modeHosts = (
  agent: AgentAdapter,
  mode: AgentAuthMode | undefined,
  configured: Array<CredentialBinding>,
): ReadonlyArray<string> => {
  const binding = configured.find((entry) => entry.agent === agent.id);
  if (mode === undefined || mode.kind === 'unsupported') {
    return agent.hosts;
  }

  if (mode.kind === 'native-login') {
    return mode.hosts;
  }

  return binding ? [binding.host, ...(mode.hosts ?? [])] : agent.hosts;
};

/**
 * The connector hosts when connectors take effect for the agent's mode. When they are on but the
 * mode cannot load them, prints a notice naming the modes that can, and allows nothing extra.
 */
const connectorHosts = (
  agent: AgentAdapter,
  mode: AgentAuthMode | undefined,
  enabled: boolean,
): ReadonlyArray<string> => {
  if (agent.connectors === undefined || !enabled) {
    return [];
  }

  if (connectorsActive(agent, mode, enabled)) {
    return agent.connectors.hosts;
  }

  const route = mode ? `${mode.provider}/${mode.mode}` : 'an unconfigured login';
  const modes = agent.connectors.modes.join(', ');
  notice(`${agent.id} connectors are on, but ${route} cannot load them. Use --mode ${modes}.`);
  return [];
};
