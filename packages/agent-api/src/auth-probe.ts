/**
 * The exact text a verification turn asks the model to return.
 */
export const AUTH_PROBE_REPLY = 'ABX_AUTH_OK';

/**
 * The verification prompt without closing punctuation. Adapters whose pinned probe ends the
 * sentence append the period themselves, because the prompt is part of the evidence identity.
 */
export const AUTH_PROBE_PROMPT = 'Reply with exactly ' + AUTH_PROBE_REPLY;

/**
 * Reports whether untrusted model text is the expected reply, ignoring surrounding whitespace.
 * Anything other than a string is rejected.
 */
export const isAuthProbeReply = (text: unknown): boolean => {
  return typeof text === 'string' && text.trim() === AUTH_PROBE_REPLY;
};
