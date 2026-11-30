import type { HostLoginClient, NativeHostGrant } from '@agent-box/agent-api';

import { CHATGPT_SCOPE, decodeJson, HostGrantRejectedError, isRecord } from '@agent-box/agent-api';

/**
 * OpenCode OAuth login method identifier for ChatGPT connected-app token sharing.
 */
const SHARING_METHOD = 'chatgpt-token-sharing';

/**
 * OpenCode integration key under which the ChatGPT connected-app grant is stored.
 */
const OPENAI_INTEGRATION = 'openai';

/**
 * Validation pattern for opaque OpenCode grant and connected-app client identifiers.
 */
const OPAQUE_IDENTIFIER = /^[A-Za-z0-9_.:-]+$/u;

/**
 * Validation pattern restricting access tokens to printable ASCII characters safe for HTTP headers.
 */
const HEADER_TOKEN = /^[!-~]+$/u;

/**
 * CLI arguments that export the standalone OpenAI credential record from the pinned OpenCode CLI.
 */
const NATIVE_EXPORT_ARGS = ['auth', 'export', OPENAI_INTEGRATION, '--standalone'];

/**
 * Read-only SQLite query selecting active OpenAI grants without reading refresh tokens. Two rows
 * are enough to detect an ambiguous profile.
 */
const SQLITE_ACTIVE_GRANT = [
  'SELECT id, active,',
  "json_extract(value, '$.type') AS type,",
  "json_extract(value, '$.methodID') AS methodID,",
  "json_extract(value, '$.access') AS access,",
  "json_extract(value, '$.expires') AS expires,",
  "json_extract(value, '$.metadata') AS metadata",
  'FROM credential',
  "WHERE integration_id = 'openai' AND active = 1 LIMIT 2",
].join(' ');

/**
 * CLI arguments that launch OpenCode's standalone interactive ChatGPT token-sharing login.
 */
const LOGIN_ARGS = [
  'auth',
  'login',
  OPENAI_INTEGRATION,
  '--method',
  SHARING_METHOD,
  '--standalone',
];

/**
 * Inputs required to resolve and verify a refreshed OpenCode ChatGPT bearer token.
 */
type OpenCodeResolution = {
  /**
   * Approved grant identity read from SQLite before invoking the native export command.
   */
  before: NativeHostGrant;

  /**
   * Runs the pinned OpenCode binary with the given arguments and returns its private stdout.
   */
  capture: (args: ReadonlyArray<string>) => string;
};

/**
 * Validated metadata attached to an OpenCode ChatGPT connected-app grant.
 */
type OpenCodeGrantMetadata = {
  /**
   * Connected-app client identifier recorded by OpenCode.
   */
  readonly clientID: string;

  /**
   * Granted OAuth scopes filtered to string entries.
   */
  readonly scopes: ReadonlyArray<string>;
};

/**
 * Common grant fields shared by SQLite rows and `auth export` credential payloads.
 */
type OpenCodeGrantFields = {
  /**
   * Credential kind (expected to be `'oauth'`).
   */
  readonly type: string | undefined;

  /**
   * Authentication method identifier (expected to match `SHARING_METHOD`).
   */
  readonly methodID: string | undefined;

  /**
   * Raw access token string from the credential record.
   */
  readonly access: string | undefined;

  /**
   * Expiration timestamp in milliseconds since the Unix epoch.
   */
  readonly expires: number | undefined;
};

/**
 * Decoded row returned by `SQLITE_ACTIVE_GRANT` with unparsed JSON metadata.
 */
type SqliteGrantRow = OpenCodeGrantFields & {
  /**
   * Primary key of the credential row.
   */
  readonly id: string | undefined;

  /**
   * True when SQLite returned the integer flag for an active credential.
   */
  readonly active: boolean;

  /**
   * Raw JSON-encoded metadata column, when present as a string.
   */
  readonly metadata: string | undefined;
};

/**
 * Decoded credential value nested inside an OpenCode `auth export` entry.
 */
type ExportGrantValue = OpenCodeGrantFields & {
  /**
   * Parsed connected-app metadata object, when valid.
   */
  readonly metadata: OpenCodeGrantMetadata | undefined;
};

/**
 * Decoded entry returned by `opencode auth export openai --standalone`.
 */
type ExportGrantRow = {
  /**
   * Grant identifier for the exported credential.
   */
  readonly id: string | undefined;

  /**
   * Integration key (filtered to `OPENAI_INTEGRATION`).
   */
  readonly integrationID: string | undefined;

  /**
   * True when this credential is marked active in OpenCode's store.
   */
  readonly active: boolean;

  /**
   * Nested credential payload when present as a JSON object.
   */
  readonly value: ExportGrantValue | undefined;
};

/**
 * OpenCode as a host login owner. It signs in through its connected-app flow in a dedicated
 * standalone server, keeps its configuration and database under the profile home, and renews a
 * token only when it approaches expiry.
 */
export const openCodeClient: HostLoginClient = {
  /**
   * The agent whose native binary signs in. It keys host profiles and login references.
   */
  agent: 'opencode',

  /**
   * Human-readable product name shown in host login prompts and status output.
   */
  label: 'OpenCode',

  /**
   * Reading the active grant requires the fixed, read-only SQLite invocation.
   */
  helper: 'sqlite3',

  /**
   * Arguments passed to the pinned OpenCode binary to start interactive ChatGPT sign-in.
   */
  loginArgs: LOGIN_ARGS,

  /**
   * Confines XDG directories and OpenCode state to the private profile home while disabling
   * unrelated project config and network model fetches.
   */
  environment: (home) => ({
    XDG_CACHE_HOME: home + '/cache',
    XDG_CONFIG_HOME: home + '/config',
    XDG_DATA_HOME: home + '/data',
    XDG_STATE_HOME: home + '/state',
    OPENCODE_DB: 'opencode.db',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  }),

  /**
   * Returns the expected `opencode --version` output, which is the bare version string.
   */
  versionOutput: (version) => version,

  /**
   * Verifies database privacy and reads the active ChatGPT grant without refreshing it.
   */
  readGrant: ({ home, assertPrivateDatabase, readDatabase }) =>
    readOpenCodeHostGrant(home, (path, query) => {
      assertPrivateDatabase(path);
      return readDatabase(path, query);
    }),

  /**
   * Exports the active OpenAI grant through OpenCode and verifies its identity before returning the
   * bearer.
   */
  resolveToken: ({ capture, before }) => resolveOpenCodeHostToken({ before, capture }),

  /**
   * OpenCode only renews tokens when close to expiry rather than rotating unconditionally.
   */
  refreshOnDemand: false,
};

/**
 * Reads the current v2.4.3 grant without initializing a server or refreshing the credential.
 */
export const readOpenCodeHostGrant = (
  home: string,
  readDatabase: (path: string, query: string) => string,
): NativeHostGrant => {
  const path = home + '/data/opencode/opencode.db';
  const result = readDatabase(path, SQLITE_ACTIVE_GRANT);
  if (result.trim() === '') {
    throw missingGrant();
  }

  const [row, second] = parseSqliteRows(result);
  if (row === undefined || second !== undefined) {
    throw missingGrant();
  }

  if (!row.active || row.metadata === undefined) {
    throw missingGrant();
  }

  return parseGrant(row.id, row, parseMetadataJson(row.metadata));
};

/**
 * Resolves the pinned native export and checks the selected grant before releasing a bearer.
 */
export const resolveOpenCodeHostToken = (options: OpenCodeResolution): string => {
  // A targeted export initializes the OpenAI plugin. Its credential resolver owns renewal.
  const active = parseExportRows(options.capture(NATIVE_EXPORT_ARGS)).filter(
    (row) => row.integrationID === OPENAI_INTEGRATION && row.active,
  );
  const [row] = active;
  if (active.length !== 1 || row === undefined || row.value === undefined) {
    throw missingGrant();
  }

  const grant = parseGrant(row.id, row.value, row.value.metadata);
  if (grant.account !== options.before.account || grant.identity !== options.before.identity) {
    throw new HostGrantRejectedError(
      'The selected OpenCode ChatGPT grant changed. Sign in again to select it.',
    );
  }

  return grant.token;
};

/**
 * Validates the decoded OpenCode OAuth grant fields and metadata, throwing `HostGrantRejectedError`
 * when the credential is missing required scopes, identifiers, or token formatting.
 */
const parseGrant = (
  id: string | undefined,
  value: OpenCodeGrantFields,
  metadata: OpenCodeGrantMetadata | undefined,
): NativeHostGrant => {
  if (value.type !== 'oauth' || value.methodID !== SHARING_METHOD || !isIdentifier(id)) {
    throw missingGrant();
  }

  const { access, expires } = value;
  if (access === undefined || !HEADER_TOKEN.test(access)) {
    throw missingGrant();
  }

  if (expires === undefined || !Number.isSafeInteger(expires) || expires <= 0) {
    throw missingGrant();
  }

  if (metadata === undefined || !isIdentifier(metadata.clientID)) {
    throw missingGrant();
  }

  if (!metadata.scopes.includes(CHATGPT_SCOPE)) {
    throw missingGrant();
  }

  // The upstream store records the connected app and grant ID but does not expose an account ID.
  return { account: id, identity: metadata.clientID, token: access, expiresAt: expires };
};

/**
 * Returns true when `value` is a non-empty string matching OpenCode's opaque identifier syntax.
 */
const isIdentifier = (value: string | undefined): value is string =>
  value !== undefined && OPAQUE_IDENTIFIER.test(value);

/**
 * Extracts validated connected-app metadata from a decoded JSON value, or returns `undefined`.
 */
const extractMetadata = (value: unknown): OpenCodeGrantMetadata | undefined => {
  if (!isRecord(value) || typeof value.clientID !== 'string' || !Array.isArray(value.scopes)) {
    return undefined;
  }

  return {
    clientID: value.clientID,
    scopes: value.scopes.filter((scope): scope is string => typeof scope === 'string'),
  };
};

/**
 * Converts one decoded SQLite JSON entry into a typed grant row, or `undefined` if not an object.
 */
const parseSqliteRow = (value: unknown): SqliteGrantRow | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    active: value.active === 1,
    type: typeof value.type === 'string' ? value.type : undefined,
    methodID: typeof value.methodID === 'string' ? value.methodID : undefined,
    access: typeof value.access === 'string' ? value.access : undefined,
    expires: typeof value.expires === 'number' ? value.expires : undefined,
    metadata: typeof value.metadata === 'string' ? value.metadata : undefined,
  };
};

/**
 * Converts the nested `value` object of an `auth export` entry into typed grant fields.
 */
const parseExportValue = (value: unknown): ExportGrantValue | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    type: typeof value.type === 'string' ? value.type : undefined,
    methodID: typeof value.methodID === 'string' ? value.methodID : undefined,
    access: typeof value.access === 'string' ? value.access : undefined,
    expires: typeof value.expires === 'number' ? value.expires : undefined,
    metadata: extractMetadata(value.metadata),
  };
};

/**
 * Converts one decoded `auth export` JSON entry into a typed export row, or `undefined` if not an
 * object.
 */
const parseExportRow = (value: unknown): ExportGrantRow | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    integrationID: typeof value.integrationID === 'string' ? value.integrationID : undefined,
    active: value.active === true,
    value: parseExportValue(value.value),
  };
};

/**
 * Decodes SQLite JSON output into typed grant rows, throwing on malformed JSON or non-array data.
 */
const parseSqliteRows = (text: string): Array<SqliteGrantRow> => {
  let decoded: unknown;
  try {
    decoded = decodeJson(text);
  } catch {
    throw invalidNativeOutput();
  }

  if (!Array.isArray(decoded)) {
    throw invalidNativeOutput();
  }

  const entries: ReadonlyArray<unknown> = decoded;
  const rows: Array<SqliteGrantRow> = [];
  for (const entry of entries) {
    const row = parseSqliteRow(entry);
    if (row === undefined) {
      throw invalidNativeOutput();
    }

    rows.push(row);
  }

  return rows;
};

/**
 * Decodes a JSON-encoded SQLite metadata column, throwing on malformed JSON.
 */
const parseMetadataJson = (text: string): OpenCodeGrantMetadata | undefined => {
  try {
    return extractMetadata(decodeJson(text));
  } catch {
    throw invalidNativeOutput();
  }
};

/**
 * Decodes `opencode auth export` JSON output into typed export entries, throwing on malformed JSON
 * or non-array data.
 */
const parseExportRows = (text: string): Array<ExportGrantRow> => {
  let decoded: unknown;
  try {
    decoded = decodeJson(text);
  } catch {
    throw invalidNativeOutput();
  }

  if (!Array.isArray(decoded)) {
    throw invalidNativeOutput();
  }

  const entries: ReadonlyArray<unknown> = decoded;
  const rows: Array<ExportGrantRow> = [];
  for (const entry of entries) {
    const row = parseExportRow(entry);
    if (row === undefined) {
      throw invalidNativeOutput();
    }

    rows.push(row);
  }

  return rows;
};

/**
 * Creates the rejection error thrown when no valid active ChatGPT connected-app grant is present.
 */
const missingGrant = (): HostGrantRejectedError =>
  new HostGrantRejectedError(
    'OpenCode requires an active Sign in with ChatGPT connection for this profile.',
  );

/**
 * Creates the error thrown when SQLite or `opencode auth export` emits unreadable JSON.
 */
const invalidNativeOutput = (): Error =>
  new Error('OpenCode returned an unreadable credential record.');
