import { credentialHandlePattern } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';

/**
 * Overall timeout for the guest `opencode-auth` setup command.
 */
const PREPARE_TIMEOUT = '45s';

/**
 * Per-invocation timeout in milliseconds for the OpenCode CLI during guest credential import.
 */
const CLI_TIMEOUT_MS = 10_000;

/**
 * Maximum stdout/stderr byte budget captured from the guest OpenCode CLI during import.
 */
const CLI_OUTPUT_LIMIT_BYTES = 64 * 1024;

/**
 * Far-future epoch timestamp in milliseconds written to the guest OAuth record so OpenCode relies
 * on host-side renewal instead of attempting local refresh.
 */
const EXTERNAL_EXPIRY_MS = 8_640_000_000_000_000;

/**
 * Receives only the VM's opaque handle for the OpenCode connection.
 */
export const CHATGPT_HANDLE_ENV = 'ABX_OPENCODE_CHATGPT_BEARER';

/**
 * Relative guest directory used by OpenCode's standalone connected-app server.
 */
export const CHATGPT_DATA_DIRECTORY = '.abx-opencode-chatgpt';

/**
 * Imports the VM handle into a guest-only OAuth record with no renewal credential.
 */
export const prepareChatGPTConnection = guestCommand(
  'opencode-auth',
  {
    handleEnv: CHATGPT_HANDLE_ENV,
    handlePattern: credentialHandlePattern('OPENAI'),
    dataDirectory: CHATGPT_DATA_DIRECTORY,
    cliTimeoutMs: CLI_TIMEOUT_MS,
    cliOutputLimitBytes: CLI_OUTPUT_LIMIT_BYTES,
    externalExpiryMs: EXTERNAL_EXPIRY_MS,
  },
  { timeout: PREPARE_TIMEOUT, killAfter: '2s' },
);
