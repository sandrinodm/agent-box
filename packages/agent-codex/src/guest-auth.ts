import type { HostLogin } from '@agent-box/agent-api';

import { credentialHandlePattern, GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';

/**
 * Guest directory where Codex stores its configuration and external auth stub.
 */
const CODEX_GUEST_HOME = GUEST_HOME + '/.codex';

/**
 * Guest environment variable carrying the selected ChatGPT workspace account identifier.
 */
const ACCOUNT_ENV = 'ABX_CODEX_ACCOUNT_ID';

/**
 * Guest environment variable receiving the opaque VM credential handle for ChatGPT auth.
 */
const HANDLE_ENV = 'ABX_CODEX_ACCESS_TOKEN';

/**
 * Timeout applied to the guest `codex-auth` setup command.
 */
const PREPARE_TIMEOUT = '5s';

/**
 * Maximum byte size accepted when reading or validating the guest Codex auth file.
 */
const AUTH_FILE_LIMIT_BYTES = 16 * 1024;

/**
 * Lifetime in seconds embedded in the synthetic guest identity token written for Codex.
 */
const IDENTITY_LIFETIME_SECONDS = 60 * 60;

/**
 * Placeholder signature segment embedded in the guest stub JWT so Codex accepts its format.
 */
const STUB_SIGNATURE = 'agent-box-guest';

/**
 * Guest environment mapping that passes the selected ChatGPT workspace account ID.
 */
type CodexAccountEnvironment = {
  /**
   * Selected ChatGPT workspace account identifier for the guest stub.
   */
  readonly [ACCOUNT_ENV]: string;
};

/**
 * Guest environment points to Codex's usual home so unrelated settings are preserved.
 */
export const codexDeviceEnvironment = {
  /**
   * Absolute path to the guest Codex home directory.
   */
  CODEX_HOME: CODEX_GUEST_HOME,
};

/**
 * Passes the selected ChatGPT workspace to the guest stub. The value is an account ID, never a
 * bearer.
 */
export const codexAccountEnvironment = (login: HostLogin): CodexAccountEnvironment => ({
  [ACCOUNT_ENV]: login.account,
});

/**
 * Keeps Codex's credential store in a guest file and its client out of daemon mode.
 */
export const CODEX_FILE_STORE_ARGS = ['--no-daemon', '-c', 'cli_auth_credentials_store="file"'];

/**
 * Installs the external token stub as the guest user, refusing raw tokens and native auth files.
 */
export const prepareCodexDevice = guestCommand(
  'codex-auth',
  {
    accountEnv: ACCOUNT_ENV,
    handleEnv: HANDLE_ENV,
    handlePattern: credentialHandlePattern('CODEX_CHATGPT'),
    identityLifetimeSeconds: IDENTITY_LIFETIME_SECONDS,
    stubSignature: STUB_SIGNATURE,
    maxBytes: AUTH_FILE_LIMIT_BYTES,
  },
  { timeout: PREPARE_TIMEOUT },
);

/**
 * CLI overrides keep managed Codex credentials on their selected HTTP Responses routes.
 */
export const codexProviderArgs = (mode: 'api-key' | 'device'): Array<string> => {
  const device = mode === 'device';
  const name = device ? 'abx-chatgpt' : 'abx-api-key';
  const url = device ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1';
  const provider = `model_providers.${name}`;
  const auth = device ? [] : ['-c', `${provider}.env_key="OPENAI_API_KEY"`];
  return [
    ...CODEX_FILE_STORE_ARGS,
    '-c',
    `model_provider="${name}"`,
    '-c',
    `${provider}.name="${name}"`,
    '-c',
    `${provider}.base_url="${url}"`,
    '-c',
    `${provider}.wire_api="responses"`,
    '-c',
    `${provider}.requires_openai_auth=${device}`,
    '-c',
    `${provider}.supports_websockets=false`,
    ...auth,
  ];
};
