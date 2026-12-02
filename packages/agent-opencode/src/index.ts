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
  isAuthProbeReply,
  isRecord,
  OPENAI_HOST,
  parseJsonLines,
} from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';

import {
  CHATGPT_DATA_DIRECTORY,
  CHATGPT_HANDLE_ENV,
  prepareChatGPTConnection,
} from './guest-auth.ts';
import { openCodeClient } from './host-login.ts';

/**
 * Default OpenAI model selected for OpenCode's ChatGPT connected-app route.
 */
const OPENAI_CHATGPT_MODEL = 'gpt-6.2-sol';

/**
 * Timeout applied to the guest `require-env` check before launching API-key sessions.
 */
const REQUIRE_ENV_TIMEOUT = '5s';

/**
 * Shared OpenCode guest environment flags that pin the database filename and disable external model
 * fetches and workspace config overrides.
 */
const commonGuestEnvironment = {
  /**
   * SQLite database filename stored inside the mode-specific `XDG_DATA_HOME`.
   */
  OPENCODE_DB: 'opencode.db',

  /**
   * Prevents OpenCode from fetching remote model catalogs on startup.
   */
  OPENCODE_DISABLE_MODELS_FETCH: '1',

  /**
   * Prevents project-level OpenCode config files from overriding managed routes.
   */
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
};

/**
 * Provider and model pair serialized into OpenCode's inline configuration.
 */
type ProviderRoute = {
  /**
   * OpenCode provider key (for example `'anthropic'` or `'openai'`).
   */
  readonly provider: string;

  /**
   * Model identifier under `provider`.
   */
  readonly model: string;

  /**
   * Provider settings written into the OpenCode config. The connected app needs none.
   */
  readonly settings?: Record<string, string>;
};

/**
 * Parameters describing one API-key authentication mode for OpenCode.
 */
type ApiKeyRoute = {
  /**
   * OpenCode provider key and credential name.
   */
  readonly provider: string;

  /**
   * Upstream API hostname allowed through the box network proxy.
   */
  readonly host: string;

  /**
   * Guest environment variable name holding the API key or proxy handle.
   */
  readonly env: string;

  /**
   * Default model identifier pinned for this provider route.
   */
  readonly model: string;
};

/**
 * Deny policy entry written into OpenCode config during authentication probes.
 */
type OpenCodePolicy = {
  /**
   * Action category blocked by the rule.
   */
  readonly action: string;

  /**
   * Resource glob matched by the rule.
   */
  readonly resource: string;

  /**
   * Policy decision applied to matching actions.
   */
  readonly effect: 'deny';
};

/**
 * Inline OpenCode configuration serialized into `OPENCODE_CONFIG_CONTENT`.
 */
type OpenCodeConfig = {
  /**
   * Pinned `provider/model` string for the session.
   */
  readonly model: string;

  /**
   * Provider allowlist limiting OpenCode to the selected route.
   */
  readonly enabled_providers: ReadonlyArray<string>;

  /**
   * Optional per-provider HTTP transport and credential settings.
   */
  providers?: Record<string, { readonly settings: Record<string, string> }>;

  /**
   * Optional policy rules disabling tool and MCP execution during auth probes.
   */
  policies?: ReadonlyArray<OpenCodePolicy>;
};

/**
 * Serializes an inline OpenCode JSON configuration for `route`, adding tool-denial policies when
 * building an authentication probe.
 */
const configure = (route: ProviderRoute, options: { readonly probe: boolean }): string => {
  const { provider, model, settings } = route;
  const config: OpenCodeConfig = {
    model: provider + '/' + model,
    enabled_providers: [provider],
  };
  if (settings) {
    config.providers = { [provider]: { settings } };
  }

  if (options.probe) {
    config.policies = [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
    ];
  }

  return JSON.stringify(config);
};

/**
 * Extracts the string `part.messageID` from a decoded OpenCode JSON event, or `undefined` when
 * missing or non-string.
 */
const messageId = (event: unknown): string | undefined => {
  if (!isRecord(event) || !isRecord(event.part)) {
    return undefined;
  }

  return typeof event.part.messageID === 'string' ? event.part.messageID : undefined;
};

/**
 * Verifies that newline-delimited OpenCode probe output contains no error or tool-use events, ends
 * with a `step_finish` stop event, and includes the expected probe reply for the same message ID.
 */
const isSuccessfulTurn = (output: string): boolean => {
  const events = parseJsonLines(output);
  if (events === undefined) {
    return false;
  }

  const records = events.filter(isRecord);
  if (records.some((event) => event.type === 'error' || event.type === 'tool_use')) {
    return false;
  }

  const last = events.at(-1);
  const id = messageId(last);
  if (!isRecord(last) || !isRecord(last.part) || id === undefined) {
    return false;
  }

  if (last.type !== 'step_finish' || last.part.reason !== 'stop') {
    return false;
  }

  return records.some(
    (event) =>
      event.type === 'text' &&
      isRecord(event.part) &&
      event.part.messageID === id &&
      isAuthProbeReply(event.part.text),
  );
};

/**
 * Builds an authentication probe that runs a single non-interactive JSON turn against `route`.
 */
const modelProbe = (route: ProviderRoute): AuthProbe => ({
  args: [
    'run',
    '--model',
    route.provider + '/' + route.model,
    '--format',
    'json',
    AUTH_PROBE_PROMPT + '.',
  ],
  environment: { OPENCODE_CONFIG_CONTENT: configure(route, { probe: true }) },
  success: isSuccessfulTurn,
});

/**
 * Constructs a credential-backed OpenCode API-key auth mode with an isolated guest data directory.
 */
const apiKeyMode = ({ provider, host, env, model }: ApiKeyRoute): CredentialAuthMode => {
  const settings = {
    baseURL: 'https://' + host + '/v1',
    transport: 'http',
    apiKey: '{env:' + env + '}',
  };
  const route = { provider, model, settings };
  return {
    kind: 'credential',
    provider,
    mode: 'api-key',
    detail: 'Uses a host-managed API key with a separate OpenCode setup for this provider.',
    credential: { name: provider, env, host },
    environment: {
      ...commonGuestEnvironment,
      XDG_DATA_HOME: GUEST_HOME + '/.abx-opencode-' + provider,
      OPENCODE_CONFIG_CONTENT: configure(route, { probe: false }),
    },
    guestArgs: ['--standalone'],
    prepareGuest: guestCommand('require-env', { name: env }, { timeout: REQUIRE_ENV_TIMEOUT }),
    probe: modelProbe(route),
  };
};

/**
 * Anthropic API-key authentication mode for OpenCode.
 */
const anthropic = apiKeyMode({
  provider: 'anthropic',
  host: ANTHROPIC_HOST,
  env: 'ANTHROPIC_API_KEY',
  model: 'claude-sonnet-5-5',
});

/**
 * OpenAI API-key authentication mode for OpenCode.
 */
const openai = apiKeyMode({
  provider: 'openai',
  host: OPENAI_HOST,
  env: 'OPENAI_API_KEY',
  model: 'gpt-6.2-sol',
});

/**
 * Provider route used by OpenCode's ChatGPT connected-app authentication mode.
 */
const chatgptRoute = {
  /**
   * OpenCode provider key for the ChatGPT connected app.
   */
  provider: 'openai',

  /**
   * Default model identifier pinned for ChatGPT connected-app sessions.
   */
  model: OPENAI_CHATGPT_MODEL,
};

/**
 * Host-managed ChatGPT connected-app authentication mode for OpenCode.
 */
const chatgpt: HostLoginAuthMode = {
  /**
   * Discriminant identifying a host-managed native login flow.
   */
  kind: 'host-login',

  /**
   * Native OpenCode host login client that reads and refreshes the connected-app grant.
   */
  client: openCodeClient,

  /**
   * Provider key exposed to users and credential routing.
   */
  provider: 'openai',

  /**
   * Authentication mode name distinguishing connected-app login from API keys.
   */
  mode: 'chatgpt',

  /**
   * Describes who handles sign-in and renewal.
   */
  detail: 'OpenCode manages the ChatGPT connected-app login and renewal on the host.',

  /**
   * Proxy credential binding injecting the opaque ChatGPT handle into the guest.
   */
  credential: { name: 'openai', env: CHATGPT_HANDLE_ENV, host: OPENAI_HOST },

  /**
   * Guest environment isolating the connected-app data directory and inline provider config.
   */
  environment: {
    ...commonGuestEnvironment,
    XDG_DATA_HOME: GUEST_HOME + '/' + CHATGPT_DATA_DIRECTORY,
    OPENCODE_CONFIG_CONTENT: configure(chatgptRoute, { probe: false }),
  },

  /**
   * Runs OpenCode in standalone mode so it uses the isolated guest credential store.
   */
  guestArgs: ['--standalone'],

  /**
   * Guest preparation command importing the VM handle into OpenCode's local OAuth store.
   */
  prepareGuest: prepareChatGPTConnection,

  /**
   * Non-interactive turn probe verifying that the ChatGPT connected-app route succeeds.
   */
  probe: modelProbe(chatgptRoute),
};

/**
 * OpenCode selects the pinned provider route for both key and connected-app authentication.
 */
export const opencode: AgentAdapter = {
  /**
   * Stable adapter identifier used in CLI flags, image recipes, and host login profiles.
   */
  id: 'opencode',

  /**
   * Default egress allowlist required for OpenCode sessions.
   */
  hosts: [ANTHROPIC_HOST],

  /**
   * Base guest environment variables; mode-specific variables are attached on each auth mode.
   */
  environment: {},

  /**
   * Pinned Linux x64 and ARM64 OpenCode release tarballs verified by SHA-256 digest.
   */
  install: {
    version: '2.4.3',
    amd64: {
      kind: 'tarball',
      host: 'opencode.ai',
      url: 'https://opencode.ai/files/bin/2.4.3/opencode-linux-x64.tar.gz',
      hash: 'sha256',
      digest: '1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7',
      member: 'opencode',
    },
    arm64: {
      kind: 'tarball',
      host: 'opencode.ai',
      url: 'https://opencode.ai/files/bin/2.4.3/opencode-linux-arm64.tar.gz',
      hash: 'sha256',
      digest: '6c7390a391917b0c241a1530b2efb40ac7255d9a2c49dd363f5c7dc8178adaeb',
      member: 'opencode',
    },
  },

  /**
   * Supported Anthropic/OpenAI API-key and ChatGPT connected-app authentication modes.
   */
  authModes: [
    anthropic,
    openai,
    chatgpt,
    {
      kind: 'unsupported',
      provider: 'openai',
      mode: 'login',
      detail:
        'Select chatgpt for the connected-app sign-in. Legacy Codex logins use another route.',
    },
  ],

  /**
   * `abx auth set opencode` saves an API key unless `--mode` says otherwise.
   */
  defaultAuthMode: 'api-key',

  /**
   * Builds the guest command vector with `--auto` enabled for non-interactive tool approvals.
   */
  launch: (args) => ['opencode', '--auto'].concat(args),
};
