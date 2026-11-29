import type { AgentAdapter } from '@agent-box/agent-api';

import { GUEST_HOME, guestJsonSetup } from '@agent-box/agent-api';

/**
 * Absolute path where the guest image installs the Cursor agent launcher script.
 */
const EXECUTABLE = '/usr/local/bin/cursor';

/**
 * Pinned Cursor CLI release identifier embedded in the Linux bundle download URLs.
 */
const VERSION = '2026.11.22-e9042b2';

/**
 * Host serving the pinned Linux Cursor CLI tarballs during image builds.
 */
const DOWNLOAD_HOST = 'downloads.cursor.com';

/**
 * Primary Cursor API hostname allowed when guest-native login is enabled.
 */
const CURSOR_HOST = 'api2.cursor.sh';

/**
 * Home-relative directory holding Cursor's CLI configuration file inside the guest.
 */
const CONFIG_DIR = '.cursor';

/**
 * Home-relative `XDG_CONFIG_HOME` directory isolating Cursor's guest-native login tokens.
 */
const NATIVE_AUTH_DIR = '.agent-box-cursor';

/**
 * Cursor runs from the reviewed native Linux bundle and keeps explicit native login in the guest.
 */
export const cursor: AgentAdapter = {
  /**
   * Stable adapter identifier used in CLI flags and image recipes.
   */
  id: 'cursor',

  /**
   * Absolute guest executable path verified by image readiness checks.
   */
  executable: EXECUTABLE,

  /**
   * Default egress allowlist; Cursor requires no network hosts until native login is enabled.
   */
  hosts: [],

  /**
   * Base guest environment variables; login-specific paths are attached on the native-login mode.
   */
  environment: {},

  /**
   * Pinned Linux x64 and ARM64 Cursor CLI tarballs verified by SHA-256 digest.
   */
  install: {
    version: VERSION,
    amd64: {
      kind: 'directory-tarball',
      host: DOWNLOAD_HOST,
      url: 'https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/x64/agent-cli-package.tar.gz',
      hash: 'sha256',
      digest: '7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3',
      root: 'dist-package',
      launcher: 'cursor-agent',
      requiredFiles: ['node', 'index.js', 'package.json'],
    },
    arm64: {
      kind: 'directory-tarball',

      host: DOWNLOAD_HOST,
      url: `https://${DOWNLOAD_HOST}/lab/${VERSION}/linux/arm64/agent-cli-package.tar.gz`,
      hash: 'sha256',
      // Measured from the vendor's Linux ARM64 bundle linked by https://cursor.com/install.
      digest: '7b7dd0020fb9a2a9e1e7e3f39e2f9f512d1dd9577174ecda8aa82ac31dbc9565',
      root: 'dist-package',
      launcher: 'cursor-agent',
      requiredFiles: ['node', 'index.js', 'package.json'],
    },
  },

  /**
   * Authentication modes exposed for Cursor, permitting only guest-native browser login.
   */
  authModes: [
    {
      kind: 'unsupported',
      provider: 'cursor',
      mode: 'api-key',
      detail: 'The CLI exchanges API keys for reusable guest access and refresh tokens.',
    },
    {
      kind: 'native-login',
      provider: 'cursor',
      mode: 'login',
      detail: 'Native browser login stores its account tokens inside the selected box.',
      hosts: [CURSOR_HOST, 'cursor.com'],
      environment: {
        AGENT_CLI_CREDENTIAL_STORE: 'file',
        CURSOR_CONFIG_DIR: `${GUEST_HOME}/${CONFIG_DIR}`,
        NO_OPEN_BROWSER: '1',
        XDG_CONFIG_HOME: `${GUEST_HOME}/${NATIVE_AUTH_DIR}`,
      },
      prepareGuest: guestJsonSetup({
        path: [CONFIG_DIR, 'cli-config.json'],
        defaults: { version: 1, editor: { vimMode: false }, permissions: { allow: [], deny: [] } },
        update: { network: { useHttp1ForAgent: true } },
        privateDirectories: [[NATIVE_AUTH_DIR, 'cursor']],
      }),
    },
  ],

  /**
   * Builds the guest command vector with self-updating disabled so the pinned bundle stays intact.
   */
  launch: (args) => [EXECUTABLE, '--disable-auto-update', ...args],
};
