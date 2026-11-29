import type { AgentAdapter, CredentialAuthMode } from '@agent-box/agent-api';

import { ANTHROPIC_HOST, GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';

import { claudeAuthProbe } from './auth-probe.ts';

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
    version: '2.1.332',
    amd64: {
      kind: 'npm',
      packageName: '@anthropic-ai/claude-code',
      tarball: {
        url: 'https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.332.tgz',
        integrity:
          'sha512-tvSh6bLvEbd97APD31AnojOrRC3AmcRj5R8sF8QIQitu3x2ucOb1kKmTkGDw41kjva+CGJfpkt+wYouk6yv56Q==',
        native: {
          packageName: '@anthropic-ai/claude-code-linux-x64',
          url: 'https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz',
          integrity:
            'sha512-f4JWhzwYutJIHScC7/dYOPX6s28tt7ZADhsOi8zwOHq5fFPEuUeChh2NMfinSg0GrUckYxaeebC4h0DqiKzLcw==',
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
   * Supported Anthropic API-key, unsupported OAuth token, and in-guest native login routes.
   */
  authModes: [
    claudeApiKey,
    {
      kind: 'unsupported',
      provider: 'anthropic',
      mode: 'oauth-token',
      detail: 'Select an Anthropic API key or sign in directly to Claude Code in the box.',
    },
    {
      provider: 'anthropic',
      kind: 'native-login',
      mode: 'login',
      detail: 'Run claude auth login in the box, where Claude Code keeps and renews its login.',
      accountCommands: ['auth'],
      guestProfile: { directory: '.claude', file: '.credentials.json', format: 'claude' },
      hosts: [ANTHROPIC_HOST, 'claude.ai', 'claude.com', 'platform.claude.com'],
      environment: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    },
  ],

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
