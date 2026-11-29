import type { AgentName } from './contract.ts';
import type { JsonObject, JsonValue } from './json.ts';

import { decodeJson, isJsonObject, isJsonValue } from './json.ts';

/**
 * RFC 6750 bearer token character set (base64/JWT-safe token characters without whitespace).
 */
const BEARER = /^[A-Za-z0-9._~+/-]+=*$/u;

/**
 * Upper byte/character length accepted by `isBearer` to bound untrusted token payloads.
 */
const MAX_BEARER_LENGTH = 16 * 1024;

/**
 * The OAuth scope that lets a ChatGPT login be used directly as an API bearer.
 */
export const CHATGPT_SCOPE = 'chatgpt.tokens.use.direct';

/**
 * The shortest remaining lifetime, in milliseconds, of a token handed to a box.
 */
export const MINIMUM_VALIDITY_MS = 5 * 60_000;

/**
 * The native authority rejected a grant, or the approved profile's identity changed.
 */
export class HostGrantRejectedError extends Error {}

/**
 * True for a `HostGrantRejectedError`.
 */
export const isHostGrantRejected = (error: unknown): error is HostGrantRejectedError => {
  return error instanceof HostGrantRejectedError;
};

/**
 * Native grant identity and current access token. Expiry is expressed in milliseconds since epoch.
 */
export type NativeHostGrant = {
  /**
   * Provider account or workspace identifier pinned when the host profile was approved.
   */
  readonly account: string;

  /**
   * Stable consent or login owner identifier checked on every refresh to detect account swaps.
   */
  readonly identity: string;

  /**
   * Current bearer access token held on the host for backend credential substitution.
   */
  readonly token: string;

  /**
   * Token expiration timestamp in milliseconds since the Unix epoch.
   */
  readonly expiresAt: number;
};

/**
 * The approved account and consent a profile was created with.
 */
export type GrantIdentity = Pick<NativeHostGrant, 'account' | 'identity'>;

/**
 * A pinned native client bound to one private profile home. The host runs every operation: it
 * checks the pinned binary, keeps credential output private and bounded, and enforces its
 * private-file rules on every read, so a client never touches the file system or spawns directly.
 */
export type HostLoginAccess = {
  /**
   * The private profile home the native client keeps its configuration and grant in.
   */
  readonly home: string;

  /**
   * Runs the pinned binary with these arguments and returns its private stdout.
   */
  readonly capture: (args: ReadonlyArray<string>) => string;

  /**
   * Runs a Node.js `program` as `node -e program -- <pinned binary> ...args` and returns its
   * private stdout. The program receives the verified binary path as its first argument.
   */
  readonly captureProgram: (program: string, args: ReadonlyArray<string>) => string;

  /**
   * Runs a read-only SQLite query against a database and returns its JSON rows.
   */
  readonly readDatabase: (path: string, query: string) => string;

  /**
   * Reads a user-only JSON file through the host's private-file checks. Throws on any violation.
   */
  readonly readPrivateJson: (path: string) => JsonValue;

  /**
   * Rejects a database that is linked, foreign-owned, writable by others or outside `home`.
   */
  readonly assertPrivateDatabase: (path: string) => void;
};

/**
 * A request for the current bearer of an approved profile.
 */
export type HostTokenRequest = HostLoginAccess & {
  /**
   * The grant read under the profile lock before the native client ran.
   */
  readonly before: NativeHostGrant;

  /**
   * Whether the caller requires the native client to rotate the token.
   */
  readonly refresh: boolean;

  /**
   * The current time in milliseconds since epoch.
   */
  readonly now: number;
};

/**
 * Everything the host needs to know about one native client that owns a login.
 */
export type HostLoginClient = {
  /**
   * The agent whose native binary signs in. It names the binary, keys host profiles and appears in
   * `host-login://` references, so it must equal the adapter's id.
   */
  readonly agent: AgentName;

  /**
   * The product name used in progress messages.
   */
  readonly label: string;

  /**
   * Arguments that start an interactive login in a fresh private home.
   */
  readonly loginArgs: ReadonlyArray<string>;

  /**
   * Environment that keeps the client's configuration and credentials inside `home`.
   */
  readonly environment: (home: string) => Record<string, string>;

  /**
   * The exact `--version` output of the pinned release.
   */
  readonly versionOutput: (version: string) => string;

  /**
   * Install roots below the user's home, in addition to the host's defaults, where the pinned
   * binary may live. The host still applies its ownership and permission checks to them.
   */
  readonly trustedRoots?: (userHome: string) => ReadonlyArray<string>;

  /**
   * Exact npm package and relative Node entrypoint admitted for an interpreted Linux install.
   * Omitting it requires a native executable.
   */
  readonly linuxPackage?:
    | {
        /**
         * Installed npm package name, including its scope.
         */
        readonly name: string;

        /**
         * Launcher relative to the package manifest.
         */
        readonly entry: string;
      }
    | undefined;

  /**
   * System executable the adapter needs in addition to its client. Linux validates this helper
   * before sign-in and profile selection as well as immediately before use.
   */
  readonly helper?: 'node' | 'sqlite3' | undefined;

  /**
   * Reads the stored grant without refreshing it. Throws when no usable grant exists.
   */
  readonly readGrant: (access: HostLoginAccess) => NativeHostGrant;

  /**
   * Asks the native client for a current bearer. Throws a rejection for a revoked grant.
   */
  readonly resolveToken: (request: HostTokenRequest) => string;

  /**
   * False when the client only renews a token that is close to expiry.
   */
  readonly refreshOnDemand: boolean;
};

/**
 * Throws a rejection when a grant belongs to a different account or consent than approved.
 */
export const assertGrantIdentity = (selected: GrantIdentity, grant: GrantIdentity): void => {
  if (selected.account !== grant.account || selected.identity !== grant.identity) {
    throw changedIdentity();
  }
};

/**
 * Explains that the stored or native identity of a host login differs from its selection.
 */
export const changedIdentity = (): HostGrantRejectedError => {
  return new HostGrantRejectedError(
    'The host login account or consent changed. Select a new host login profile.',
  );
};

/**
 * Accepts a bounded string made only of characters valid in a bearer credential.
 */
export const isBearer = (value: unknown): value is string => {
  return typeof value === 'string' && value.length <= MAX_BEARER_LENGTH && BEARER.test(value);
};

/**
 * Accepts a positive safe integer timestamp.
 */
export const isExpiration = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
};

/**
 * Returns a decoded JSON object, or undefined for any other value.
 */
export const asRecord = (value: unknown): JsonObject | undefined => {
  return isJsonObject(value) ? value : undefined;
};

/**
 * Parses JSON from a native client. Malformed text yields undefined instead of throwing.
 */
export const parseJson = (text: string): JsonValue | undefined => {
  try {
    const parsed = decodeJson(text);
    return isJsonValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
