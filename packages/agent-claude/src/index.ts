import type { AgentAdapter, AgentConnectors, CredentialAuthMode } from '@agent-box/agent-api';

import { ANTHROPIC_HOST, GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';

import { claudeAuthProbe, claudeOAuthProbe } from './auth-probe.ts';

/**
 * V8 old-space heap cap in MiB for the guest `claude-probe` transcript inspection command.
 */
const TRANSCRIPT_HEAP_MIB = 64;

/**
 * Wall-clock timeout passed to the guest `claude-probe` command when checking a transcript.
 */
const TRANSCRIPT_TIMEOUT = '5s';

/**
 * Claude Code's Anthropic API-key route and its streaming verification probe.
 */
const claudeApiKey: CredentialAuthMode = {
  /**
   * Marks this route as a host-held static secret substituted by the backend.
   */
  kind: 'credential',

  /**
   * Provider key used to select and display Anthropic credentials.
   */
  provider: 'anthropic',

  /**
   * Authentication method identifier selected by CLI auth configuration.
   */
  mode: 'api-key',

  /**
   * Describes how this API-key mode authenticates.
   */
  detail: 'Uses a host-managed API key scoped to the Anthropic API.',

  /**
   * Host-to-guest credential binding for `ANTHROPIC_API_KEY` scoped to Anthropic's API host.
   */
  credential: { name: 'anthropic', env: 'ANTHROPIC_API_KEY', host: ANTHROPIC_HOST },

  /**
   * Signals to Claude Code that the host manages provider routing and key substitution.
   */
  environment: { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' },

  /**
   * Bounded streaming turn used to verify the Anthropic API-key route end-to-end.
   */
  probe: claudeAuthProbe,
};

/**
 * Claude Code's long-lived subscription token from `claude setup-token`. The token never enters the
 * guest: Claude Code sends it as a bearer to the Anthropic API, where the backend substitutes it.
 */
const claudeOAuthToken: CredentialAuthMode = {
  /**
   * Marks this route as a host-held static secret substituted by the backend.
   */
  kind: 'credential',

  /**
   * Provider key used to select and display Anthropic credentials.
   */
  provider: 'anthropic',

  /**
   * Authentication method identifier selected by CLI auth configuration.
   */
  mode: 'oauth-token',

  /**
   * Describes where the token comes from and how to pick the API key instead.
   */
  detail:
    'Uses a host-managed Claude subscription token from claude setup-token, scoped to the ' +
    'Anthropic API. Use --mode api-key for an Anthropic API key.',

  /**
   * Host-to-guest binding for `CLAUDE_CODE_OAUTH_TOKEN`, which Claude Code sends as a bearer to
   * Anthropic's API host. The name differs from the API-key binding so receipts never mix them.
   */
  credential: { name: 'anthropic-oauth', env: 'CLAUDE_CODE_OAUTH_TOKEN', host: ANTHROPIC_HOST },

  /**
   * Bounded streaming turn without `--bare`, which would ignore the token.
   */
  probe: claudeOAuthProbe,
};

/**
 * Claude.ai connectors (Gmail, Google Drive and others connected to the account). Claude Code
 * fetches the list from the Anthropic API and calls the tools through Anthropic's MCP proxy, and
 * only a full `claude auth login` carries the `user:mcp_servers` scope they need. Tokens from
 * `claude setup-token` and API keys cannot load them.
 */
const claudeConnectors: AgentConnectors = {
  /**
   * Shown by `abx auth status` and when the setting is turned on.
   */
  detail:
    'Loads the claude.ai connectors of the signed-in account, which act with its permissions. ' +
    'Only anthropic/login can use them; setup-token tokens and API keys lack the scope.',

  /**
   * The in-guest login is the only mode whose token carries `user:mcp_servers`.
   */
  modes: ['login'],

  /**
   * Anthropic's MCP proxy, which serves every connector tool call.
   */
  hosts: ['mcp-proxy.anthropic.com'],

  /**
   * Claude Code's switch that skips fetching claude.ai connectors.
   */
  disabledEnvironment: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
};

/**
 * Claude Code starts as the VM's non-root agent user.
 */
export const claude: AgentAdapter = {
  /**
   * Canonical adapter identifier used in CLI flags, image recipes, and profile keys.
   */
  id: 'claude',

  /**
   * Default HTTPS endpoint required when Claude Code runs without an explicit auth mode.
   */
  hosts: [ANTHROPIC_HOST],

  /**
   * Suppresses in-guest self-updates so boxes stay on the template's pinned Claude Code release.
   */
  environment: { DISABLE_AUTOUPDATER: '1' },

  /**
   * Pinned `@anthropic-ai/claude-code` npm package and native amd64 tarball metadata.
   */
  install: {
    version: '2.1.334',
    amd64: {
      kind: 'npm',
      packageName: '@anthropic-ai/claude-code',
      tarball: {
        url: 'https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.334.tgz',
        integrity:
          'sha512-yMCkuvXBNicF9La9cXZyo2J1Szz1tbiihk5Bu9bGf5+QkC+xvd7ECx5UEuHVFY/f8w+pVN90HRKyWYtyMZuHRw==',
        native: {
          packageName: '@anthropic-ai/claude-code-linux-x64',
          url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.334.tgz',
          integrity:
            'sha512-yTE0god52MSUmvLiIasNaY2H3ZRaeP5Utdke0WhmmrZA4QrekCh8ZvzYCDRaYSBNFCwbsAOtz4i7cWrbQH5EHw==',
          executable: 'claude',
          launcher: 'bin/claude.exe',
        },
      },
    },
    arm64: {
      kind: 'npm',
      packageName: '@anthropic-ai/claude-code',
    },
  },

  /**
   * Guest home-relative directory linked to the host-backed transcript share.
   */
  transcripts: '.claude/projects',

  /**
   * Builds a bounded guest `claude-probe` command to check whether the `-work` transcript for `id`
   * contains saved dialogue.
   */
  conversationProbe: (id) =>
    guestCommand(
      'claude-probe',
      { id, path: GUEST_HOME + '/.claude/projects/-work/' + id + '.jsonl' },
      {
        timeout: TRANSCRIPT_TIMEOUT,
        nodeFlags: ['--max-old-space-size=' + TRANSCRIPT_HEAP_MIB],
      },
    ),

  /**
   * The subscription token first, as the default, then the Anthropic API key and in-guest login.
   */
  authModes: [
    claudeOAuthToken,
    claudeApiKey,
    {
      provider: 'anthropic',
      kind: 'native-login',
      mode: 'login',
      detail: 'Run claude auth login in the box, where Claude Code keeps and renews its login.',
      accountCommands: ['auth'],
      guestProfile: { directory: '.claude', file: '.credentials.json', format: 'claude' },
      hosts: [ANTHROPIC_HOST, 'claude.ai', 'claude.com', 'platform.claude.com'],
    },
  ],

  /**
   * `abx auth set claude` saves a subscription token unless `--mode` says otherwise.
   */
  defaultAuthMode: 'oauth-token',

  /**
   * Off by default; `abx auth connectors claude on` or `--connectors` turns them on.
   */
  connectors: claudeConnectors,

  /**
   * Builds the `claude` guest command vector, skipping interactive permission prompts and passing
   * `--session-id` for a fresh conversation or `--resume` for an existing one.
   */
  launch: (args, conversation) => {
    const command = ['claude', '--dangerously-skip-permissions'];
    if (conversation !== undefined) {
      const flag = conversation.kind === 'fresh' ? '--session-id' : '--resume';
      command.push(flag, conversation.id);
    }

    return command.concat(args);
  },
};
