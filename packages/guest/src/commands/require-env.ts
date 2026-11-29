import type { RequireEnvPayload } from '../types.ts';

/**
 * Verifies that the named environment variable is set to a non-empty string. Throws when missing or
 * empty.
 */
export const requireEnv = (payload: RequireEnvPayload): void => {
  if (!process.env[payload.name]) {
    throw new Error(`Required environment variable ${payload.name} is not set`);
  }
};
