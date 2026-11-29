import type {
  HostLoginAccess,
  HostLoginClient,
  HostTokenRequest,
  NativeHostGrant,
} from '@agent-box/agent-api';

import {
  asRecord,
  assertGrantIdentity,
  CHATGPT_SCOPE,
  isBearer,
  isExpiration,
  isHostGrantRejected,
  MINIMUM_VALIDITY_MS,
} from '@agent-box/agent-api';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/**
 * Multiplier converting seconds to milliseconds for Pi's `--min-expiry` margin.
 */
const SECONDS_TO_MS = 1000;

/**
 * Arguments passed to Pi's CLI to start an interactive OpenAI OAuth login on the host.
 */
const LOGIN_ARGS = ['auth', 'login', 'openai'];

/**
 * The Pi CLI as a host login owner. Its bearer command renews a token below a requested lifetime.
 */
export const piClient: HostLoginClient = {
  /**
   * The agent whose native binary signs in. It keys host profiles and login references.
   */
  agent: 'pi',

  /**
   * Human-readable name shown in login prompts and readiness diagnostics.
   */
  label: 'Pi',

  /**
   * Linux npm installs link this reviewed Node entrypoint into the prefix bin directory.
   */
  linuxPackage: { name: '@earendil-works/pi-coding-agent', entry: 'dist/bundle/cli.js' },

  /**
   * Subcommand vector invoked when the user signs into Pi on the host.
   */
  loginArgs: LOGIN_ARGS,

  /**
   * Maps a profile home directory to the environment variable Pi reads for its auth store.
   */
  environment: (home) => ({ PI_CODING_AGENT_DIR: home }),

  /**
   * Returns Pi's raw `--version` output unchanged for host version diagnostics.
   */
  versionOutput: (version) => version,

  /**
   * Pi's installer places the binary below ~/.pi and links it from ~/.local/bin.
   */
  trustedRoots: (userHome) => [userHome + '/.pi'],

  /**
   * Loads the stored OpenAI OAuth consent and expiry from the profile's private `auth.json`.
   */
  readGrant: (access) => readPiGrant(access),

  /**
   * Obtains a valid bearer token via Pi's CLI, renewing on demand when requested.
   */
  resolveToken: (request) => resolvePiToken(request),

  /**
   * Signals that Pi supports renewing an expiring bearer token without re-prompting the user.
   */
  refreshOnDemand: true,
};

/**
 * Captures a bearer token from Pi's CLI. If a forced refresh fails because Pi persisted a rotated
 * token shorter than the requested lifetime, re-reads the grant, verifies the consent identity did
 * not change, and retries without forcing another rotation.
 */
const resolvePiToken = (request: HostTokenRequest): string => {
  const { capture, before, refresh, now } = request;
  try {
    return piGrantToken(capture(piGrantArgs(before, refresh, now)));
  } catch (error) {
    if (!refresh || isHostGrantRejected(error)) {
      throw error;
    }

    // Pi can persist a new token whose lifetime falls below the forced refresh threshold.
    const after = readPiGrant(request);
    assertGrantIdentity(before, after);
    if (before.token === after.token) {
      throw error;
    }

    return piGrantToken(capture(piGrantArgs(after, false, now)));
  }
};

/**
 * Reads Pi's dynamically issued consent identity and the stored expiry, rejecting API keys.
 */
const readPiGrant = ({ home, readPrivateJson }: HostLoginAccess): NativeHostGrant => {
  const auth = asRecord(readPrivateJson(join(home, 'auth.json')));
  const grant = asRecord(auth?.openai);
  if (grant?.type !== 'oauth' || !isBearer(grant.clientId) || !isBearer(grant.access)) {
    throw invalidPiGrant();
  }

  if (!isBearer(grant.refresh) || !isExpiration(grant.expires)) {
    throw invalidPiGrant();
  }

  if (!Array.isArray(grant.scopes) || !grant.scopes.includes(CHATGPT_SCOPE)) {
    throw invalidPiGrant();
  }

  // Pi discards the identity token. The dynamic client ID represents this consent across refreshes.
  const identity = 'pi-' + createHash('sha256').update(grant.clientId).digest('hex');
  return { account: identity, identity, token: grant.access, expiresAt: grant.expires };
};

/**
 * Requests Pi's native renewal when a token is short-lived or the caller requests a rotation.
 */
const piGrantArgs = (grant: NativeHostGrant, refresh: boolean, now: number): Array<string> => {
  const minLifetimeMs = refresh
    ? Math.max(MINIMUM_VALIDITY_MS, grant.expiresAt - now + SECONDS_TO_MS)
    : MINIMUM_VALIDITY_MS;
  return [
    'auth',
    'print-bearer-token',
    '--provider',
    'openai',
    '--min-expiry',
    `${minLifetimeMs}ms`,
  ];
};

/**
 * Accepts only a single credential value from the private Pi capture.
 */
const piGrantToken = (output: string): string => {
  const token = output.trim();
  if (!isBearer(token)) {
    throw invalidPiGrant();
  }

  return token;
};

/**
 * Constructs the sanitized error thrown when Pi's `auth.json` or bearer output lacks a usable
 * ChatGPT OAuth grant.
 */
const invalidPiGrant = (): Error => new Error('The Pi profile has no usable ChatGPT consent.');
