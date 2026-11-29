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
    version: '1.5.17',
    amd64: {
      kind: 'tarball',
      host: 'storage.googleapis.com',
      url:
        'https://storage.googleapis.com/download/storage/v1/b/antigravity-public/o/' +
        'antigravity-cli%2F1.5.17-4823843970351104%2Flinux-x64%2Fcli_linux_x64.tar.gz' +
        '?generation=1795576152867675&alt=media',
      hash: 'sha512',
      digest:
        '71a967aa16e0ab5d87196bcd6772130bdab55b2fd768cd24d21b1da401ff9f602' +
        '80b976cad3dc14a2d646233b0eaf8caf87c490eed73044d54550cbb3d8d67d2',
      member: 'antigravity',
    },
    arm64: {
      kind: 'tarball',

      host: 'storage.googleapis.com',
      url:
        'https://storage.googleapis.com/antigravity-public/antigravity-cli/' +
        '1.5.17-4823843970351104/linux-arm/cli_linux_arm64.tar.gz',
      hash: 'sha512',
      digest:
        'e4f086d0730b325cfd438ea90396ee78eb23a3110ef7f792824c8817b8d0432462b7' +
        'b5f91b3d933fc1932a6f4ba73de505e2e96f44448c9fb2427292ead716f7',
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
        'Warning: a consumer Google login inside a box can suspend Antigravity and Gemini CLI ' +
        'access. Google treats another agent wrapping agy as a Terms of Service violation, and a ' +
        'repeat after the one-time appeal is described as permanent. Prefer google/api-key. ' +
        'If you continue, sign in with agy inside the box; the guest stores the credential. ' +
        'Use a named profile to move the login between boxes.',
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
