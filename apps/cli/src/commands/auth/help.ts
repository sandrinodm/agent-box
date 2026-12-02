import type { AgentAdapter, AgentAuthMode } from '@agent-box/agent-api';

import { bindsCredential } from '@agent-box/agent-api';

import type { HelpPage } from '../command.ts';
import type { Flag } from '../flags.ts';

import { availableAuthAccess } from '../../agents.ts';
import { flag } from '../flags.ts';
import {
  CHECKOUT_FLAG,
  FROM_FLAG,
  MODE_FLAG,
  PROFILE_FLAG,
  PROVIDER_FLAG,
  REPO_FLAG,
} from './auth-flags.ts';
import { resolveAuthSubject } from './subject.ts';

/**
 * Usage line and example for inspecting GitHub authentication status.
 */
const GITHUB_STATUS = 'abx auth status github';

/**
 * Usage synopsis for saving an explicit GitHub repository checkout mapping.
 */
const GITHUB_MAPPING = 'abx auth set github --repo OWNER/REPO --checkout PATH --from URI';

/**
 * Shared note explaining that GitHub mappings can be stored while credential binding is disabled.
 */
const GITHUB_NOTE = 'GitHub mappings can be saved. GitHub credential binding is disabled.';

/**
 * The note shared by the auth pages about GitHub support.
 */
export const GITHUB_AUTH_NOTE = GITHUB_NOTE;

/**
 * The usage line of a GitHub mapping.
 */
export const GITHUB_MAPPING_USAGE = GITHUB_MAPPING;

/**
 * Usage synopsis and flags generated for an agent's `abx auth set` command.
 */
type AgentSelectionHelp = {
  /**
   * Formatted `abx auth set <id> ...` usage line reflecting the agent's supported modes and routes.
   */
  usage: string;

  /**
   * Options applicable to `abx auth set` for the agent's available modes.
   */
  flags: Array<Flag>;
};

/**
 * Static help page rendered for `abx help auth github`.
 */
const GITHUB_HELP: HelpPage = {
  /**
   * One-line summary for the GitHub auth help topic.
   */
  summary: 'Inspect or configure an explicit GitHub checkout mapping.',

  /**
   * Status and mapping configuration synopses for GitHub.
   */
  usage: [GITHUB_STATUS, GITHUB_MAPPING],

  /**
   * Options accepted by `abx auth set github`.
   */
  flags: [
    REPO_FLAG,
    CHECKOUT_FLAG,
    flag(FROM_FLAG.name, 'Save a secret reference for the mapping.', { value: 'URI' }),
  ],

  /**
   * Advisory note on current GitHub credential-binding support.
   */
  notes: [GITHUB_NOTE],

  /**
   * Concrete status and mapping examples for GitHub.
   */
  examples: [
    GITHUB_STATUS,
    'abx auth set github --repo owner/repo --checkout /path/to/checkout ' +
      "--from 'op://Development/GitHub/token'",
  ],
};

/**
 * Describes GitHub mappings or every authentication form of a built-in agent. Throws a usage error
 * for an unknown subject.
 */
export function describeAuthSubject(name: string): HelpPage {
  const subject = resolveAuthSubject(name);
  return subject === 'github' ? GITHUB_HELP : describeAgentAuth(subject);
}

/**
 * Builds the subject-specific help page for a built-in agent from its declared auth modes.
 */
function describeAgentAuth(agent: AgentAdapter): HelpPage {
  const { id, authModes } = agent;
  const available = authModes.filter((mode) => mode.kind !== 'unsupported');
  const status = `abx auth status ${id}`;
  const usage = [`${status} [--json]`];
  const flags: Array<Flag> = [];
  if (available.length > 0) {
    const selection = describeAgentSelection(agent, available);
    usage.push(selection.usage);
    flags.push(...selection.flags);
  }

  const hostLogins = available.filter((mode) => mode.kind === 'host-login');
  if (hostLogins.length > 0) {
    usage.push(
      `abx auth login ${id} --provider PROVIDER --mode MODE [--profile NAME]`,
      `abx auth set ${id} --provider PROVIDER --mode MODE --profile NAME`,
    );
    flags.push(PROFILE_FLAG);
  }

  if (available.some(hasProbe)) {
    usage.push(`abx auth verify ${id}`);
  }

  if (available.some(bindsCredential)) {
    usage.push(`abx auth refresh <box> ${id}`, `abx auth revoke <box> ${id}`);
  }

  if (agent.connectors !== undefined) {
    usage.push(`abx auth connectors ${id} on|off`);
  }

  return {
    summary: `Inspect and configure credentials for ${id}.`,
    usage,
    flags,
    notes: [
      `Run ${status} to check saved settings and verification.`,
      '',
      'Authentication modes',
      ...authModes.map(describeMode),
      '',
      ...describeConnectors(agent),
    ],
    examples: [status, ...available.map((mode) => configurationExample(id, mode))],
  };
}

/**
 * Builds the `abx auth set` usage synopsis and flag list tailored to an agent's supported modes.
 */
function describeAgentSelection(
  { id, defaultAuthMode }: AgentAdapter,
  available: ReadonlyArray<AgentAuthMode>,
): AgentSelectionHelp {
  const modes = [...new Set(available.map((mode) => mode.mode))];
  const defaultMode = modes.find((mode) => mode === defaultAuthMode);
  const onlyMode = modes.length === 1 ? modes[0] : undefined;
  const modeUsage = defaultMode ? '[--mode MODE]' : `--mode ${onlyMode ?? 'MODE'}`;
  const modeFlag = defaultMode
    ? flag(MODE_FLAG.name, MODE_FLAG.description, { value: 'MODE', default: defaultMode })
    : flag(MODE_FLAG.name, 'Choose an available login method.', {
        value: onlyMode ?? 'MODE',
      });
  const parts = [`abx auth set ${id}`, '[--provider PROVIDER]', modeUsage];
  const flags = [PROVIDER_FLAG, modeFlag];

  const routes = [...new Set(available.flatMap(availableAuthAccess))];
  if (routes.length > 0) {
    parts.push(`[--access ${routes.join('|')}]`);
    flags.push(
      flag('--access', 'Select an access route listed for the chosen mode.', { choices: routes }),
    );
  }

  if (available.some((mode) => mode.kind === 'credential')) {
    parts.push('[--from URI]');
    flags.push(FROM_FLAG);
  }

  return { usage: parts.join(' '), flags };
}

/**
 * Builds the "Account connectors" note section for an agent that offers connectors, or nothing.
 */
function describeConnectors({ id, connectors }: AgentAdapter): Array<string> {
  if (connectors === undefined) {
    return [];
  }

  return [
    'Account connectors (off by default)',
    `  ${connectors.detail}`,
    `  Turn them on with abx auth connectors ${id} on, or per box with --connectors.`,
    '',
  ];
}

/**
 * Reports whether an auth mode supports live verification via `abx auth verify`.
 */
function hasProbe(mode: AgentAuthMode): boolean {
  return bindsCredential(mode) && mode.probe !== undefined;
}

/**
 * Formats one indented mode summary line for the "Authentication modes" help section.
 */
function describeMode(mode: AgentAuthMode): string {
  const routes = availableAuthAccess(mode);
  const access = mode.kind === 'unsupported' ? 'unsupported' : `access: ${routes.join(', ')}`;
  return `  ${mode.provider} / ${mode.mode} (${access}) — ${mode.detail}`;
}

/**
 * Returns a copy-pasteable `abx auth` example command appropriate for the mode's kind.
 */
function configurationExample(id: string, mode: AgentAuthMode): string {
  const selection = `--provider ${mode.provider} --mode ${mode.mode}`;
  if (mode.kind === 'host-login') {
    return `abx auth login ${id} ${selection} --profile work`;
  }

  if (mode.kind === 'native-login') {
    return `abx auth set ${id} ${selection} --access local`;
  }

  if (mode.kind === 'credential') {
    return `abx auth set ${id} ${selection} --from 'op://Development/${mode.provider}/${mode.mode}'`;
  }

  return `abx auth set ${id} ${selection}`;
}
