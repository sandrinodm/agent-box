import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';
import type { AgentSelection, AuthAccess } from '@agent-box/auth';

import { parseLoginReference, selectionAccess } from '@agent-box/auth';
import { isatty } from 'node:tty';

import type { AuthConfig } from '../../auth/config.ts';
import type { boxRenewalStatus } from '../../boxes/credentials/renewal-status.ts';
import type { JsonOutput } from '../command.ts';
import type { AuthSubject } from './subject.ts';

import { AGENT_NAMES, authModeStatus, availableAuthAccess, getAgent } from '../../agents.ts';
import { theme } from '../../output/style.ts';
import { accent, detail, section, terminalPage } from '../../output/terminal.ts';
import { printJson } from '../json-output.ts';

/**
 * Page header shown when `abx auth status` renders to an interactive terminal.
 */
const STATUS_TITLE = 'Auth · Status';

/**
 * Detail line stating that GitHub credential binding is currently disabled.
 */
const GITHUB_BINDING_STATUS = 'Credential binding is disabled.';

/**
 * Plain-text summary line printed for GitHub authentication status outside a TTY.
 */
const GITHUB_STATUS = 'GitHub read-only authentication. ' + GITHUB_BINDING_STATUS;

/**
 * Guidance shown for experimental global-access login routes in human-readable status output.
 */
const GLOBAL_ACCESS_DETAIL =
  'Select --auth-profile NAME when creating a box. Stop the owning box to hand off its login.';

/**
 * Detail line shown instead of the mode's default note once template streaming evidence passes.
 */
const VERIFIED_DETAIL = 'Streaming was verified for the active template.';

/**
 * Optional callback reporting whether a given agent and auth mode were verified against the active
 * VM template.
 */
type Evidence = ((agent: AgentAdapter, mode: AgentAuthMode) => boolean) | undefined;

/**
 * Rendering state for printing one agent auth mode to stdout.
 */
type ModeReport = {
  /**
   * Saved configuration entry for the agent, or undefined when none is configured.
   */
  selected: AgentSelection | undefined;

  /**
   * Whether cached template evidence verified this mode.
   */
  verified: boolean;

  /**
   * Whether stdout is an interactive TTY, selecting styled vs plain line formatting.
   */
  terminal: boolean;
};

/**
 * JSON summary of GitHub authentication support and configured repository mappings.
 */
type GitHubStatusJson = {
  /**
   * Current verification state of GitHub authentication.
   */
  status: string;

  /**
   * Whether GitHub credential binding is enabled for boxes.
   */
  credentialBinding: boolean;

  /**
   * Number of explicit repository checkout mappings saved in auth config.
   */
  mappings: number;
};

/**
 * JSON summary of an agent's saved authentication selection.
 */
type ConfiguredAuthJson = {
  /**
   * Provider name saved for the agent.
   */
  provider: string;

  /**
   * Authentication mode name saved for the agent.
   */
  mode: string;

  /**
   * Effective access route derived from the saved credential reference.
   */
  access: AuthAccess;

  /**
   * Host-managed login profile name, or null for non-host-login selections.
   */
  profile: string | null;
};

/**
 * One mode-and-access row in an agent's `abx auth status --json` payload.
 */
type AuthModeJson = {
  /**
   * Provider name for the auth mode.
   */
  provider: string;

  /**
   * Mode identifier within the provider.
   */
  mode: string;

  /**
   * Auth mode category (`credential`, `host-login`, `native-login`, or `unsupported`).
   */
  kind: AgentAuthMode['kind'];

  /**
   * Access route represented by this row, or null for unsupported modes.
   */
  access: AuthAccess | null;

  /**
   * Effective status (`verified`, `experimental`, `unverified`, or `unsupported`).
   */
  status: string;

  /**
   * Whether this provider, mode, and access route match the agent's saved configuration.
   */
  configured: boolean;

  /**
   * Human-readable explanation of the mode or its current verification evidence.
   */
  description: string;
};

/**
 * Per-agent section in the `abx auth status --json` document.
 */
type AgentStatusJson = {
  /**
   * Built-in agent identifier.
   */
  name: string;

  /**
   * Currently saved selection for this agent, or null when unconfigured.
   */
  configured: ConfiguredAuthJson | null;

  /**
   * Expanded list of auth mode rows, one per supported access route (or one for unsupported modes).
   */
  modes: Array<AuthModeJson>;

  /**
   * Whether new boxes load the agent's account connectors, or null when the agent offers none.
   */
  connectors: ConnectorState | null;
};

/**
 * Saved account-connector setting of an agent.
 */
type ConnectorState = 'on' | 'off';

/**
 * Top-level payload emitted by `abx auth status --json`.
 */
export type AuthStatusDocument = {
  /**
   * Status entries for the requested agent or all built-in agents; empty for the `github` subject.
   */
  agents: Array<AgentStatusJson>;

  /**
   * GitHub summary, or null when filtered to a single agent subject.
   */
  github: GitHubStatusJson | null;
};

/**
 * Documents the `abx auth status --json` payload for subject status and `--box` renewal queries.
 */
export const AUTH_STATUS_JSON: JsonOutput = {
  /**
   * Prose shown with the shape in `abx help auth status`.
   */
  description:
    'Authentication support per agent and for GitHub. "configured" is the saved selection or ' +
    'null. Each mode appears once per access route; unsupported modes have access null. ' +
    '"connectors" is the account-connector setting, null for agents without connectors. ' +
    '"agents" is empty for the github subject, and "github" is null for an agent subject. With --box the result contains box, machine, worker, action and credentials (agent, state, checkedAt and expiresAt in Unix milliseconds).',

  /**
   * Field names and value types of the subject status document.
   */
  shape: {
    agents: [
      {
        name: 'string',
        configured: {
          provider: 'string',
          mode: 'string',
          access: 'masked | global | local',
          profile: 'string | null',
        },
        modes: [
          {
            provider: 'string',
            mode: 'string',
            kind: 'credential | host-login | native-login | unsupported',
            access: 'masked | global | local | null',
            status: 'verified | unverified | experimental | unsupported',
            configured: 'boolean',
            description: 'string',
          },
        ],
        connectors: 'on | off | null',
      },
    ],
    github: { status: 'unverified', credentialBinding: 'boolean', mappings: 'number' },
  },
};

/**
 * Prints support and configuration status, using cached image evidence when available.
 */
export const printAuthStatus = (
  config: AuthConfig,
  subject: AuthSubject | undefined,
  evidence: Evidence,
): void => {
  const terminal = isatty(1);
  if (terminal) {
    console.log(terminalPage(STATUS_TITLE));
    console.log('');
  }

  if (subject === 'github') {
    printGitHubStatus(config, terminal);
    return;
  }

  const agents = subject === undefined ? AGENT_NAMES.map(getAgent) : [subject];
  for (const agent of agents) {
    if (agent === undefined) {
      continue;
    }

    showAgentStatus(config, agent, terminal, evidence);
    if (subject === undefined && terminal) {
      console.log('');
    }
  }

  if (subject === undefined) {
    printGitHubStatus(config, terminal);
  }
};

/**
 * Builds the `abx auth status --json` document. A subject limits it to one agent (and `github` to
 * null) or to GitHub (and `agents` to an empty list).
 */
export const authStatusJson = (
  config: AuthConfig,
  subject: AuthSubject | undefined,
  evidence: Evidence,
): AuthStatusDocument => {
  const agents = statusAgents(subject).map((agent) => agentStatusJson(config, agent, evidence));
  const github =
    subject === undefined || subject === 'github'
      ? { status: 'unverified', credentialBinding: false, mappings: config.github.length }
      : null;
  return { agents, github };
};

/**
 * Prints GitHub mapping status without accessing credential contents.
 */
export const showGitHubStatus = (config: AuthConfig): void => {
  const terminal = isatty(1);
  if (terminal) {
    console.log(terminalPage('Auth · GitHub'));
    console.log('');
  }

  printGitHubStatus(config, terminal);
};

/**
 * Prints every auth mode for one agent, including configured markers and verification details.
 */
const showAgentStatus = (
  config: AuthConfig,
  agent: AgentAdapter,
  terminal: boolean,
  evidence: Evidence,
): void => {
  const selected = config.agents.find((entry) => entry.agent === agent.id);
  if (terminal) {
    console.log(section(agent.id));
  }

  for (const mode of agent.authModes) {
    const verified = evidence?.(agent, mode) ?? false;
    showModeStatus(agent.id, mode, { selected, verified, terminal });
  }

  showConnectorStatus(config, agent, terminal);
};

/**
 * Prints the account-connector setting of an agent that offers connectors, and nothing otherwise.
 */
const showConnectorStatus = (config: AuthConfig, agent: AgentAdapter, terminal: boolean): void => {
  const state = connectorState(config, agent);
  if (state === null || agent.connectors === undefined) {
    return;
  }

  if (terminal) {
    console.log('  connectors  ·  ' + state);
    console.log(modeDetail(agent.connectors.detail));
  } else {
    console.log(`${agent.id} connectors ${state}. ${agent.connectors.detail}`);
  }
};

/**
 * Resolves the list of agent adapters to include in `authStatusJson` for the given subject filter.
 */
function statusAgents(subject: AuthSubject | undefined): Array<AgentAdapter> {
  if (subject === 'github') {
    return [];
  }

  if (subject !== undefined) {
    return [subject];
  }

  return AGENT_NAMES.flatMap((name) => getAgent(name) ?? []);
}

/**
 * Builds the JSON status object for a single agent, expanding each supported mode per access route.
 */
function agentStatusJson(
  config: AuthConfig,
  agent: AgentAdapter,
  evidence: Evidence,
): AgentStatusJson {
  const selected = config.agents.find((entry) => entry.agent === agent.id);
  const modes: Array<AuthModeJson> = [];
  for (const mode of agent.authModes) {
    if (mode.kind === 'unsupported') {
      modes.push(modeJson(mode, { access: null, status: 'unsupported', configured: false }));
      continue;
    }

    const verified = evidence?.(agent, mode) ?? false;
    for (const access of availableAuthAccess(mode)) {
      const configured = configuredMarker(mode, access, selected) !== '';
      const status = accessStatus(mode, access, verified);
      modes.push(modeJson(mode, { access, status, configured }));
    }
  }

  return {
    name: agent.id,
    configured: configuredJson(agent, selected),
    modes,
    connectors: connectorState(config, agent),
  };
}

/**
 * Reads whether the agent's account connectors are on, or null when the agent offers none.
 */
function connectorState(config: AuthConfig, agent: AgentAdapter): ConnectorState | null {
  if (agent.connectors === undefined) {
    return null;
  }

  return config.connectors.includes(agent.id) ? 'on' : 'off';
}

/**
 * Formats one auth mode and its computed access/verification metadata into a JSON row.
 */
function modeJson(
  mode: AgentAuthMode,
  report: { access: AuthAccess | null; status: string; configured: boolean },
): AuthModeJson {
  return {
    provider: mode.provider,
    mode: mode.mode,
    kind: mode.kind,
    access: report.access,
    status: report.status,
    configured: report.configured,
    description: modeStatusDescription(mode, report.status),
  };
}

/**
 * Reports active-template verification evidence when available, otherwise the adapter's detail.
 */
function modeStatusDescription(mode: AgentAuthMode, status: string): string {
  return status === 'verified' ? VERIFIED_DETAIL : mode.detail;
}

/**
 * Builds the `configured` JSON summary for an agent's saved selection, or null when unconfigured.
 */
function configuredJson(
  agent: AgentAdapter,
  selected: AgentSelection | undefined,
): ConfiguredAuthJson | null {
  if (selected === undefined) {
    return null;
  }

  const access = selectionAccess(selected.from);
  const mode = agent.authModes.find(
    (entry) =>
      entry.provider === selected.provider &&
      entry.mode === selected.mode &&
      availableAuthAccess(entry).includes(access),
  );
  const profile =
    mode?.kind === 'host-login' ? parseLoginReference(mode, selected.from).profile : null;
  return {
    provider: selected.provider,
    mode: selected.mode,
    access,
    profile,
  };
}

/**
 * Computes the displayed status label for one access route, marking global access experimental.
 */
function accessStatus(mode: AgentAuthMode, access: AuthAccess, verified: boolean): string {
  if (access === 'global') {
    return 'experimental';
  }

  return verified ? 'verified' : authModeStatus(mode);
}

/**
 * Prints one agent auth mode across its supported access routes in terminal or plain-text format.
 */
function showModeStatus(agent: string, mode: AgentAuthMode, report: ModeReport): void {
  const route = mode.provider + ' / ' + mode.mode;
  const title = [agent, mode.provider, mode.mode].join(' ');
  if (mode.kind === 'unsupported') {
    if (report.terminal) {
      console.log('  ' + route + '  ·  unsupported');
      console.log(modeDetail(mode.detail));
    } else {
      console.log(title + ' unsupported. ' + mode.detail);
    }

    return;
  }

  for (const access of availableAuthAccess(mode)) {
    const marker = configuredMarker(mode, access, report.selected);
    const status = accessStatus(mode, access, report.verified);
    const description =
      access === 'global' ? GLOBAL_ACCESS_DETAIL : modeStatusDescription(mode, status);

    if (report.terminal) {
      const badge = marker ? accent(marker) : '';
      console.log('  ' + route + '  ·  ' + access + '  ·  ' + status + badge);
      console.log(modeDetail(description));
    } else {
      console.log(title + ' ' + status + marker + '. Access ' + access + '. ' + description);
    }
  }
}

/**
 * Returns the parenthetical configured suffix for a mode/access pair, or an empty string if it does
 * not match the agent's saved selection.
 */
function configuredMarker(
  mode: AgentAuthMode,
  access: AuthAccess,
  selected: AgentSelection | undefined,
): string {
  if (
    selected?.provider !== mode.provider ||
    selected.mode !== mode.mode ||
    selectionAccess(selected.from) !== access
  ) {
    return '';
  }

  if (mode.kind === 'host-login') {
    const { profile } = parseLoginReference(mode, selected.from);
    return ' (configured, host profile ' + profile + ')';
  }

  return ' (configured)';
}

/**
 * Formats an indented detail line with the terminal rail prefix.
 */
function modeDetail(description: string): string {
  return '  ' + detail(theme.rail + description);
}

/**
 * Prints the GitHub authentication summary and explicit mapping count in terminal or plain format.
 */
function printGitHubStatus(config: AuthConfig, terminal: boolean): void {
  const count = config.github.length;
  if (terminal) {
    const mapping = count === 1 ? 'mapping' : 'mappings';
    console.log(section('GitHub'));
    console.log('  Read-only authentication');
    console.log(modeDetail(GITHUB_BINDING_STATUS));
    console.log(`  ${count} explicit repository ${mapping} configured.`);
    return;
  }

  console.log(GITHUB_STATUS);
  console.log(`${count} explicit repository mapping(s) configured.`);
}

/**
 * Prints the scoped worker and credential report from the owning workspace.
 */
export function printBoxRenewal(status: ReturnType<typeof boxRenewalStatus>, json: boolean): void {
  if (json) {
    printJson(status);
  } else {
    console.log(`${status.box} (${status.machine}), renewal worker ${status.worker}`);
    for (const credential of status.credentials) {
      console.log(credential.agent + ' ' + credential.state);
    }

    if (status.action) {
      console.log(status.action);
    }
  }
}
