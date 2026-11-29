import { isRecord, parseJson } from '../json.ts';

/**
 * Required `auth_mode` discriminator for ChatGPT login credentials accepted by guest profile sync.
 */
const CHATGPT_AUTH_MODE = 'chatgpt';

/**
 * Validates and reduces a Codex login JSON payload to its ChatGPT token fields, rejecting any
 * API-key login or missing tokens. Throws when the payload is malformed or invalid.
 */
export const extractCodexGrant = (bytes: Buffer): Buffer => {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = parseJson(text);
  if (!isRecord(value)) {
    throw new Error('Codex credentials payload must be a JSON object');
  }

  const tokens = value.tokens;
  if (
    value.auth_mode !== CHATGPT_AUTH_MODE ||
    Boolean(value.OPENAI_API_KEY) ||
    !isRecord(tokens) ||
    !isNonEmptyString(tokens.access_token) ||
    !isNonEmptyString(tokens.refresh_token) ||
    !isNonEmptyString(tokens.id_token)
  ) {
    throw new Error('Codex credentials must be a valid ChatGPT login without OPENAI_API_KEY');
  }

  return Buffer.from(
    JSON.stringify({
      auth_mode: CHATGPT_AUTH_MODE,
      OPENAI_API_KEY: null,
      tokens,
      last_refresh: value.last_refresh,
    }),
  );
};

/**
 * Validates and reduces an incoming Codex ChatGPT grant, or returns `undefined` to remove it.
 * Throws if `next` is not a valid ChatGPT login payload.
 */
export const mergeCodexGrant = (
  _current: Buffer | undefined,
  next: Buffer | undefined,
): Buffer | undefined => {
  return next === undefined ? undefined : extractCodexGrant(next);
};

/**
 * Narrows an unknown JSON field to a string containing at least one character.
 */
const isNonEmptyString = (value: unknown): value is string => {
  return typeof value === 'string' && value.length > 0;
};
