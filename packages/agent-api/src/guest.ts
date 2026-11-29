/**
 * Home directory of the unprivileged account every agent runs as inside a box.
 */
export const GUEST_HOME = '/home/agent';

/**
 * Anthropic's API endpoint, shared by every adapter that can use an Anthropic key.
 */
export const ANTHROPIC_HOST = 'api.anthropic.com';

/**
 * OpenAI's API endpoint, shared by every adapter that can use an OpenAI key or ChatGPT login.
 */
export const OPENAI_HOST = 'api.openai.com';

/**
 * Fixed prefix smolvm prepends to every opaque credential placeholder injected into a guest.
 */
const HANDLE_PREFIX = 'SMOL_PLACEHOLDER_';

/**
 * Regular expression fragment matching the 32-character uppercase hex token appended to a handle.
 */
const HANDLE_SUFFIX = '_[A-F0-9]{32}';

/**
 * Regular expression fragment matching any uppercase credential binding name when no scope is
 * given.
 */
const ANY_HANDLE_SCOPE = '[A-Z0-9_]+';

/**
 * Returns the anchored regular expression source for the opaque handle the backend places in a
 * guest variable instead of a credential. The scope is the upper-case binding name; omit it to
 * match a handle for any binding. The scope is inserted as written, so pass only trusted text.
 */
export const credentialHandlePattern = (scope: string = ANY_HANDLE_SCOPE): string =>
  '^' + HANDLE_PREFIX + scope + HANDLE_SUFFIX + '$';
