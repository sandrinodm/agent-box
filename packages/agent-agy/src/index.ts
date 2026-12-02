import type { AgentAdapter } from '@agent-box/agent-api';

import {
  AUTH_PROBE_PROMPT,
  guestJsonSetup,
  isAuthProbeReply,
  isRecord,
  parseJson,
} from '@agent-box/agent-api';

/**
 * Google Generative Language API hostname substituted for Gemini API-key requests.
 */
const GEMINI_HOST = 'generativelanguage.googleapis.com';

/**
 * Guest environment variable name carrying the backend placeholder for the Gemini API key.
 */
const GEMINI_KEY = 'GEMINI_API_KEY';

/**
 * Returns true when Antigravity's JSON print output reports `SUCCESS` with the expected probe
 * reply. Malformed or unexpected JSON returns false.
 */
const isSuccessfulResult = (output: string): boolean => {
  const result = parseJson(output);
  return isRecord(result) && result.status === 'SUCCESS' && isAuthProbeReply(result.response);
};

/**
 * Antigravity integration remains gated until each mode has been exercised in a VM.
 */
export const agy: AgentAdapter = {
  /**
   * Canonical adapter identifier used in CLI flags, image recipes, and profile keys.
   */
  id: 'agy',

  /**
   * No default hosts are opened when no authentication mode is selected; each mode declares its
   * own.
   */
  hosts: [],

  /**
   * No unconditional guest environment overrides; mode-specific variables live on each auth mode.
   */
  environment: {},

  /**
   * Pinned Antigravity CLI release tarballs and SHA-512 digests for amd64 and arm64 Linux guests.
   */
  install: {
    version: '1.5.21',
    amd64: {
      kind: 'tarball',
      host: 'storage.googleapis.com',
      url:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/' +
        '1.5.21-6662629461196800/linux-x64/cli_linux_x64.tar.gz',
      hash: 'sha512',
      digest:
        'bc704c0539f15dcf6f9b0661a68a2a5c18d63ef5e87061b677200e0c2f44cb93ab89' +
        '20fd3db609cd54b061559620734955112fdc64900ddaa7c48ad621dc06ae',
      member: 'antigravity',
    },
    arm64: {
      kind: 'tarball',

      host: 'storage.googleapis.com',
      url:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/' +
        '1.5.21-6662629461196800/linux-arm/cli_linux_arm64.tar.gz',
      hash: 'sha512',
      digest:
        '1a8bba2c2a1397b614be1df2101c5dad3f238a56332831ff464079ddafa1e893f6b5' +
        'a68fb05a0f316e50ae4b5297acba93c1ddef230bcfe1192d23c14c49623d',
      member: 'antigravity',
    },
  },

  /**
   * Supported Google account, Gemini API-key, and unsupported enterprise ADC authentication routes.
   */
  authModes: [
    {
      kind: 'native-login',
      provider: 'google',
      mode: 'account',
      detail:
        "Warning: Antigravity's terms allow the unmodified agy CLI to run under another tool, but " +
        'forbid using Antigravity credentials such as OAuth tokens in third-party software, and ' +
        'Google staff on its developer forum have called wrapping agy unsupported on consumer ' +
        'plans. A violation can suspend Antigravity access (not the Google account), with an ' +
        'appeal. Prefer google/api-key. If you continue, sign in with agy inside the box; the ' +
        'guest stores the credential. A named profile copies that login file between boxes.',
      guestProfile: {
        directory: '.gemini/antigravity-cli',
        file: 'antigravity-oauth-token',
        format: 'opaque',
      },
      // The browser runs on the host, so the CLI must accept its callback in the terminal.
      environment: { ANTIGRAVITY_REMOTE_OOB_AUTH: '1' },
      hosts: [
        'accounts.google.com',
        'oauth2.googleapis.com',
        'www.googleapis.com',
        'lh3.googleusercontent.com',
        'aicode.googleapis.com',
        'cloudcode-pa.googleapis.com',
        'daily-cloudcode-pa.googleapis.com',
        'antigravity-unleash.goog',
        'play.googleapis.com',
      ],
    },
    {
      kind: 'credential',
      provider: 'google',
      mode: 'api-key',
      detail: 'Uses a host-managed Gemini API key and selects Gemini in the guest.',
      credential: { name: 'gemini', env: GEMINI_KEY, host: GEMINI_HOST },
      prepareGuest: guestJsonSetup({
        path: ['.gemini', 'antigravity-cli', 'settings.json'],
        update: { modelProvider: 'gemini' },
        requireEnv: GEMINI_KEY,
      }),
      probe: {
        args: [
          '--print',
          AUTH_PROBE_PROMPT + '.',
          '--output-format',
          'json',
          '--settings',
          '{"toolPermission":"strict"}',
          '--print-timeout',
          '45s',
        ],
        success: isSuccessfulResult,
      },
    },
    {
      kind: 'unsupported',
      provider: 'google',
      mode: 'enterprise',
      detail: 'Enterprise ADC requires a separate project, IAM identity, and renewal integration.',
    },
  ],

  /**
   * `abx auth set agy` saves an API key unless `--mode` says otherwise.
   */
  defaultAuthMode: 'api-key',

  /**
   * Builds the `agy` guest command vector, skipping permission prompts and passing `--conversation`
   * when resuming an existing conversation ID.
   */
  launch: (args, conversation) => {
    const command = ['agy', '--dangerously-skip-permissions'];
    if (conversation?.kind === 'resume') {
      command.push('--conversation', conversation.id);
    }

    return command.concat(args);
  },
};
