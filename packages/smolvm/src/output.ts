/**
 * ASCII/C1 control characters, Unicode line separators, and bidi override code points escaped so
 * untrusted subprocess output cannot spoof terminal text.
 */
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/**
 * Fixed four-digit lowercase hex width used when formatting `\uXXXX` escapes.
 */
const HEX_CODEPOINT_WIDTH = 4;

/**
 * Default character cap applied to raw subprocess output before escaping and appending an ellipsis.
 */
const MAX_MESSAGE_CHARS = 1000;

/**
 * Makes subprocess or guest text safe for a CLI summary, with a fixed size bound.
 */
export const escapeOutput = (value: string, maxChars = MAX_MESSAGE_CHARS): string => {
  const prefix = value.slice(0, maxChars);
  const escaped = prefix.replaceAll(
    CONTROL_PATTERN,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(HEX_CODEPOINT_WIDTH, '0')}`,
  );
  return prefix.length === value.length ? escaped : `${escaped}…`;
};
