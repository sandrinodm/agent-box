import type {
  AgentAdapter,
  AuthProbe,
  CredentialAuthMode,
  HostLoginAuthMode,
} from '@agent-box/agent-api';

import {
  ANTHROPIC_HOST,
  AUTH_PROBE_PROMPT,
  GUEST_HOME,
  guestJsonSetup,
  isAuthProbeReply,
  isRecord,
  OPENAI_HOST,
  parseJsonLines,
} from '@agent-box/agent-api';

import { piClient } from './host-login.ts';

/**
 * Default Anthropic model used when launching Pi in API-key mode.
 */
const ANTHROPIC_MODEL = 'claude-sonnet-5-5';

/**
 * Default OpenAI model used when launching Pi in API-key mode.
 */
const OPENAI_API_MODEL = 'gpt-6.2-sol';

/**
 * Default OpenAI model used when launching Pi in ChatGPT host-login mode.
 */
const CHATGPT_MODEL = 'gpt-6.2-sol';

/**
 * Canonical OpenAI API base URL configured in Pi's guest `models.json`.
 */
const OPENAI_BASE_URL = 'https://' + OPENAI_HOST + '/v1';

/**
 * Checks whether a single message content block is a text part containing the expected auth probe
 * reply token.
 */
const isReplyPart = (part: unknown): boolean => {
  return isRecord(part) && part.type === 'text' && isAuthProbeReply(part.text);
};

/**
 * Verifies Pi's JSON-lines probe output: the final event must be an unaborted `agent_settled`, the
 * last `agent_end` must not schedule a retry, and its final assistant message must stop cleanly
 * with the auth probe reply.
 */
const isSuccessfulTurn = (output: string): boolean => {
  const events = parseJsonLines(output);
  if (events === undefined) {
    return false;
  }

  const settled = events.at(-1);
  if (!isRecord(settled) || settled.type !== 'agent_settled' || settled.aborted !== false) {
    return false;
  }

  const end = events.findLast((event) => isRecord(event) && event.type === 'agent_end');
  if (!isRecord(end) || end.willRetry || !Array.isArray(end.messages)) {
    return false;
  }

  const messages: ReadonlyArray<unknown> = end.messages;
  const message = messages.at(-1);
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return false;
  }

  const content: ReadonlyArray<unknown> = message.content;
  return message.role === 'assistant' && message.stopReason === 'stop' && content.some(isReplyPart);
};

/**
 * Non-interactive single-turn probe shared by Pi's credential and host-login auth modes.
 */
const verifyTurn: AuthProbe = {
  /**
   * CLI flags that disable sessions, tools, and extensions and emit structured JSON lines.
   */
  args: [
    '--mode',
    'json',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    AUTH_PROBE_PROMPT + '.',
  ],

  /**
   * Predicate that validates the probe's stdout stream for a completed assistant reply.
   */
  success: isSuccessfulTurn,
};

/**
 * Pi authentication mode backed by a static Anthropic API key.
 */
const anthropic: CredentialAuthMode = {
  /**
   * Discriminant identifying a static credential-backed mode.
   */
  kind: 'credential',

  /**
   * Upstream provider identifier selected by `--provider`.
   */
  provider: 'anthropic',

  /**
   * Authentication strategy label exposed to CLI selection.
   */
  mode: 'api-key',

  /**
   * Describes how this API-key mode authenticates.
   */
  detail: 'Uses a host-managed API key scoped to the Anthropic API.',

  /**
   * Host credential binding forwarded into the VM proxy and environment.
   */
  credential: { name: 'anthropic', env: 'ANTHROPIC_API_KEY', host: ANTHROPIC_HOST },

  /**
   * Isolates Pi's guest state directory for the Anthropic API-key profile.
   */
  environment: { PI_CODING_AGENT_DIR: GUEST_HOME + '/.abx-pi-anthropic' },

  /**
   * Default provider and model arguments prepended when launching Pi in the guest.
   */
  guestArgs: ['--provider', 'anthropic', '--model', ANTHROPIC_MODEL],

  /**
   * Single-turn probe used to verify live Anthropic credentials.
   */
  probe: verifyTurn,
};

/**
 * Pi authentication mode backed by a static OpenAI API key.
 */
const openai: CredentialAuthMode = {
  /**
   * Discriminant identifying a static credential-backed mode.
   */
  kind: 'credential',

  /**
   * Upstream provider identifier selected by `--provider`.
   */
  provider: 'openai',

  /**
   * Authentication strategy label exposed to CLI selection.
   */
  mode: 'api-key',

  /**
   * Describes how this API-key mode authenticates.
   */
  detail: 'Uses a host-managed API key scoped to the OpenAI API.',

  /**
   * Host credential binding forwarded into the VM proxy and environment.
   */
  credential: { name: 'openai', env: 'OPENAI_API_KEY', host: OPENAI_HOST },

  /**
   * Isolates Pi's guest state directory for the OpenAI API-key profile.
   */
  environment: { PI_CODING_AGENT_DIR: GUEST_HOME + '/.abx-pi-openai' },

  /**
   * Default provider and model arguments prepended when launching Pi in the guest.
   */
  guestArgs: ['--provider', 'openai', '--model', OPENAI_API_MODEL],

  /**
   * Writes a trailing-slash OpenAI base URL into `models.json` so Pi treats the bearer as an API
   * key rather than a subscription token.
   */
  prepareGuest: guestJsonSetup({
    path: ['.abx-pi-openai', 'models.json'],
    requireEnv: 'OPENAI_API_KEY',
    // Pi uses exact base URL equality to identify subscription bearers. The OpenAI SDK
    // normalizes the trailing slash when it joins the URL with the request path.
    update: { providers: { openai: { baseUrl: OPENAI_BASE_URL + '/' } } },
  }),

  /**
   * Single-turn probe used to verify live OpenAI API-key credentials.
   */
  probe: verifyTurn,
};

/**
 * Pi authentication mode backed by a host-managed ChatGPT OAuth login.
 */
const chatgpt: HostLoginAuthMode = {
  /**
   * Discriminant identifying a host-managed OAuth login mode.
   */
  kind: 'host-login',

  /**
   * Host login client that reads and refreshes Pi's native OAuth tokens.
   */
  client: piClient,

  /**
   * Upstream provider identifier selected by `--provider`.
   */
  provider: 'openai',

  /**
   * Authentication strategy label exposed to CLI selection.
   */
  mode: 'chatgpt',

  /**
   * Describes who handles sign-in and renewal.
   */
  detail: 'Pi manages ChatGPT sign-in and renewal on the host.',

  /**
   * Host credential binding that injects the renewed bearer into `OPENAI_API_KEY`.
   */
  credential: { name: 'openai', env: 'OPENAI_API_KEY', host: OPENAI_HOST },

  /**
   * Isolates Pi's guest state directory for the ChatGPT host-login profile.
   */
  environment: { PI_CODING_AGENT_DIR: GUEST_HOME + '/.abx-pi-chatgpt' },

  /**
   * Default provider and model arguments prepended when launching Pi in the guest.
   */
  guestArgs: ['--provider', 'openai', '--model', CHATGPT_MODEL],

  /**
   * Writes the exact OpenAI base URL into `models.json` so Pi recognizes the subscription bearer.
   */
  prepareGuest: guestJsonSetup({
    path: ['.abx-pi-chatgpt', 'models.json'],
    requireEnv: 'OPENAI_API_KEY',
    update: { providers: { openai: { baseUrl: OPENAI_BASE_URL } } },
  }),

  /**
   * Single-turn probe used to verify the ChatGPT host-login bearer.
   */
  probe: verifyTurn,
};

/**
 * Pi selects distinct Anthropic, OpenAI API-key, and ChatGPT connected-app modes.
 */
export const pi: AgentAdapter = {
  /**
   * Stable adapter identifier used in CLI flags, box state, and template recipes.
   */
  id: 'pi',

  /**
   * Default allowed egress host when no mode overrides the upstream endpoint.
   */
  hosts: [ANTHROPIC_HOST],

  /**
   * Base guest environment variables shared across all Pi auth modes.
   */
  environment: {},

  /**
   * Package installation specification for building Pi into amd64 and arm64 VM templates.
   */
  install: {
    version: '1.7.0',
    amd64: {
      kind: 'npm-lock',
      packageName: '@earendil-works/pi-coding-agent',
      profile: 'pi-1.7.0',
    },
    arm64: {
      kind: 'npm-lock',
      packageName: '@earendil-works/pi-coding-agent',
      profile: 'pi-1.7.0',
    },
  },

  /**
   * Supported and explicitly rejected authentication modes exposed by Pi.
   */
  authModes: [
    anthropic,
    openai,
    chatgpt,
    {
      kind: 'unsupported',
      provider: 'openai-codex',
      mode: 'login',
      detail: 'Pi’s legacy Codex provider requires account claims the VM credential handle lacks.',
    },
  ],

  /**
   * `abx auth set pi` saves an API key unless `--mode` says otherwise.
   */
  defaultAuthMode: 'api-key',

  /**
   * Builds the guest argv vector by prepending the `pi` binary to caller-supplied arguments.
   */
  launch: (args) => ['pi'].concat(args),
};
