import type { JsonObject } from '../json.ts';

import { isJsonObject, isRecord, parseJson } from '../json.ts';

/**
 * Top-level JSON property storing Claude's OAuth token bundle inside its credentials file.
 */
const CLAUDE_OAUTH_KEY = 'claudeAiOauth';

/**
 * Extracts only the `claudeAiOauth` grant from a Claude credentials JSON payload, returning
 * `undefined` when the key is absent. Throws when the JSON is malformed or missing OAuth tokens.
 */
export const extractClaudeGrant = (bytes: Buffer): Buffer | undefined => {
  const value = parseJsonObject(bytes);
  if (!Object.hasOwn(value, CLAUDE_OAUTH_KEY)) {
    return undefined;
  }

  const oauth = value[CLAUDE_OAUTH_KEY];
  if (
    !isRecord(oauth) ||
    !isNonEmptyString(oauth.accessToken) ||
    !isNonEmptyString(oauth.refreshToken)
  ) {
    throw new Error('Claude OAuth grant is missing required access or refresh tokens');
  }

  return Buffer.from(JSON.stringify({ [CLAUDE_OAUTH_KEY]: oauth }));
};

/**
 * Updates only `claudeAiOauth` inside Claude's credentials file while preserving unrelated keys
 * such as `mcpOAuth`. Returns `undefined` when removing `claudeAiOauth` leaves no keys behind.
 * Throws if either the current file or incoming grant is invalid JSON.
 */
export const mergeClaudeGrant = (
  current: Buffer | undefined,
  next: Buffer | undefined,
): Buffer | undefined => {
  const extracted = next === undefined ? undefined : extractClaudeGrant(next);
  const remaining: JsonObject = current === undefined ? {} : { ...parseJsonObject(current) };
  delete remaining[CLAUDE_OAUTH_KEY];
  if (extracted !== undefined) {
    const parsedNext = parseJsonObject(extracted);
    const oauth = parsedNext[CLAUDE_OAUTH_KEY];
    if (oauth !== undefined) {
      remaining[CLAUDE_OAUTH_KEY] = oauth;
    }
  }

  return Object.keys(remaining).length > 0 ? Buffer.from(JSON.stringify(remaining)) : undefined;
};

/**
 * Decodes UTF-8 JSON bytes and requires a top-level plain JSON object. Throws on invalid UTF-8,
 * malformed JSON, or non-object roots.
 */
const parseJsonObject = (bytes: Buffer): JsonObject => {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) {
    throw new Error('Claude credentials payload must be a JSON object');
  }

  return parsed;
};

/**
 * Narrows an unknown JSON field to a string containing at least one character.
 */
const isNonEmptyString = (value: unknown): value is string => {
  return typeof value === 'string' && value.length > 0;
};
