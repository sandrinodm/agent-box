import type { AgentAdapter } from '@agent-box/agent-api';

import { OPENAI_HOST } from '@agent-box/agent-api';

import { codexAuthProbe } from './auth-probe.ts';
import {
  CODEX_FILE_STORE_ARGS,
  codexAccountEnvironment,
  codexDeviceEnvironment,
  codexProviderArgs,
  prepareCodexDevice,
} from './guest-auth.ts';
import { codexClient } from './host-login.ts';

/**
 * Hostname for ChatGPT-backed Codex device authentication and inference routes.
 */
const CHATGPT_HOST = 'chatgpt.com';

/**
 * Codex's pinned guest and host authentication client version.
 */
const CODEX_VERSION = '0.172.0';

/**
 * Codex API keys and native ChatGPT device login use independent HTTP Responses routes.
 */
export const codex: AgentAdapter = {
  /**
   * Stable adapter identifier used in CLI flags, image recipes, and host login profiles.
   */
  id: 'codex',

  /**
   * Default egress allowlist required for Codex API-key sessions.
   */
  hosts: [OPENAI_HOST],

  /**
   * Base guest environment variables; mode-specific variables are attached on each auth mode.
   */
  environment: {},

  /**
   * Pinned npm package and native binary tarballs installed into guest VM templates.
   */
  install: {
    version: CODEX_VERSION,
    amd64: {
      kind: 'npm',
      packageName: '@openai/codex',
      tarball: {
        url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0.tgz',
        integrity:
          'sha512-yHf/6wbw4Zvha2M2ylDhDrU9FgfKLYgV6xSzSjlz3gxQNsiVLkXo+fPGwBqvP0A5geLtZs9wAbq+1v7+ZVWJ0g==',
        native: {
          packageName: '@openai/codex-linux-x64',
          url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-x64.tgz',
          integrity:
            'sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==',
          executable: 'vendor/x86_64-unknown-linux-musl/bin/codex',
          launcher: 'bin/codex.js',
        },
      },
    },
    arm64: {
      kind: 'npm',
      packageName: '@openai/codex',
    },
  },

  /**
   * Guest-relative directory where Codex persists session transcript files.
   */
  transcripts: '.codex/sessions',

  /**
   * Supported OpenAI API-key, host-managed device login, and guest-native device login modes.
   */
  authModes: [
    {
      kind: 'credential',
      provider: 'openai',
      mode: 'api-key',
      detail: 'Uses a host-managed API key scoped to the OpenAI API.',
      credential: { name: 'openai', env: 'OPENAI_API_KEY', host: OPENAI_HOST },
      guestArgs: codexProviderArgs('api-key'),
      probe: codexAuthProbe,
    },
    {
      kind: 'host-login',
      client: codexClient,
      provider: 'openai',
      mode: 'device',
      detail: 'Sign in to ChatGPT with Codex device authorization. Codex renews the host login.',
      credential: { name: 'codex-chatgpt', env: 'ABX_CODEX_ACCESS_TOKEN', host: CHATGPT_HOST },
      environment: codexDeviceEnvironment,
      loginEnvironment: codexAccountEnvironment,
      guestArgs: codexProviderArgs('device'),
      prepareGuest: prepareCodexDevice,
      probe: codexAuthProbe,
    },
    {
      kind: 'native-login',
      provider: 'openai',
      mode: 'device',
      accountCommands: ['login', 'logout'],
      detail:
        'Run codex login --device-auth in the box. Codex stores and renews the ChatGPT login.',
      hosts: [CHATGPT_HOST, 'auth.openai.com'],
      guestArgs: [...CODEX_FILE_STORE_ARGS, '-c', 'forced_login_method="chatgpt"'],
      environment: codexDeviceEnvironment,
      guestProfile: { directory: '.codex', file: 'auth.json', format: 'codex' },
    },
    {
      kind: 'unsupported',
      provider: 'openai',
      mode: 'login',
      detail: 'Use the device mode for a host-managed Codex ChatGPT login.',
    },
  ],

  /**
   * Builds the guest command vector with approval and sandbox prompts bypassed inside the VM.
   */
  launch: (args) => ['codex', '--dangerously-bypass-approvals-and-sandbox'].concat(args),
};
