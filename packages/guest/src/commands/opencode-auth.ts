import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type { OpenCodeAuthPayload } from '../types.ts';

import { guestHome, isOwnedFile, ownedDirectory } from '../files.ts';
import { isRecord, parseJson } from '../json.ts';

/**
 * Default path to the OpenCode CLI binary installed inside the guest VM.
 */
const DEFAULT_OPENCODE_BINARY = '/usr/local/bin/opencode';

/**
 * OpenCode auth integration identifier under which the managed ChatGPT credential is stored.
 */
const INTEGRATION = 'openai';

/**
 * OpenCode OAuth method identifier recorded on the managed credential entry.
 */
const METHOD = 'chatgpt-token-sharing';

/**
 * Fixed credential record identifier used to recognize, replace, or remove the managed entry.
 */
const CREDENTIAL_ID = 'cred_abx_chatgpt';

/**
 * Human-readable label attached to the managed credential in OpenCode's auth store.
 */
const CREDENTIAL_LABEL = 'Agent Box';

/**
 * Subdirectory inside `$XDG_DATA_HOME` where OpenCode stores its standalone SQLite database.
 */
const OPENCODE_SUBDIRECTORY = 'opencode';

/**
 * Permission bitmask forbidding group and world access (`0o077`) on OpenCode store directories and
 * files.
 */
const PRIVATE_FORBIDDEN_BITS = 0o077;

/**
 * SQLite database and journal filenames verified for private ownership inside OpenCode's store
 * directory.
 */
const STORE_FILES = [
  'opencode.db',
  'opencode.db-wal',
  'opencode.db-shm',
  'opencode.db-journal',
] as const;

/**
 * Invokes the standalone OpenCode CLI with fixed arguments and optional stdin, returning UTF-8
 * stdout.
 */
type OpenCodeRunner = (args: ReadonlyArray<string>, input?: string) => string;

/**
 * Imports the managed OpenCode ChatGPT handle into OpenCode's standalone auth store inside
 * `$XDG_DATA_HOME`. Validates the handle and directory before creating or tightening directories,
 * checks existing SQLite store files for private ownership, and verifies the imported record via
 * `opencode auth export`. Throws on any validation, ownership, or CLI failure.
 */
export const importOpenCodeAuth = (
  payload: OpenCodeAuthPayload,
  opencodeBinary: string = DEFAULT_OPENCODE_BINARY,
): void => {
  const home = guestHome();
  const expectedDirectory = join(home, payload.dataDirectory);
  const directory = process.env.XDG_DATA_HOME;
  const handle = process.env[payload.handleEnv] ?? '';
  const handlePattern = new RegExp(payload.handlePattern);
  if (!handlePattern.test(handle) || directory !== expectedDirectory) {
    throw new Error('OpenCode handle or XDG_DATA_HOME failed validation');
  }

  const previousUmask = process.umask(PRIVATE_FORBIDDEN_BITS);
  try {
    // A version check can create these directories before guest setup runs, so group and world
    // access is removed instead of being treated as tampering.
    const managed = { create: true, forbidden: PRIVATE_FORBIDDEN_BITS, tighten: true };
    ownedDirectory(directory, managed);
    const store = ownedDirectory(join(directory, OPENCODE_SUBDIRECTORY), managed);
    verifyStoreFiles(store);

    const run = createRunner(opencodeBinary, home, payload);
    const previous = readManagedHandle(run, handlePattern, payload.externalExpiryMs);
    if (previous === handle) {
      return;
    }

    if (previous !== undefined) {
      run(['auth', 'logout', INTEGRATION, CREDENTIAL_ID]);
    }

    const entry = {
      id: CREDENTIAL_ID,
      integrationID: INTEGRATION,
      label: CREDENTIAL_LABEL,
      active: true,
      value: {
        type: 'oauth',
        methodID: METHOD,
        access: handle,
        refresh: '',
        expires: payload.externalExpiryMs,
      },
    };
    run(['auth', 'import'], JSON.stringify([entry]));
    if (readManagedHandle(run, handlePattern, payload.externalExpiryMs) !== handle) {
      throw new Error('Imported OpenCode credential did not match expected handle');
    }
  } finally {
    process.umask(previousUmask);
  }
};

/**
 * Checks any existing SQLite store files in `store` for current-user ownership and private mode
 * bits. Throws if any present file fails ownership or permission checks.
 */
const verifyStoreFiles = (store: string): void => {
  for (const name of STORE_FILES) {
    const stat = lstatSync(join(store, name), { throwIfNoEntry: false });
    if (stat !== undefined && !isOwnedFile(stat, PRIVATE_FORBIDDEN_BITS)) {
      throw new Error(`OpenCode store file ${name} failed ownership or mode checks`);
    }
  }
};

/**
 * Builds a bounded `OpenCodeRunner` that invokes `opencodeBinary` with `--standalone` in `home`.
 * Throws when the process fails to spawn, times out, or exits non-zero.
 */
const createRunner = (
  opencodeBinary: string,
  home: string,
  payload: OpenCodeAuthPayload,
): OpenCodeRunner => {
  return (args, input) => {
    const baseOptions = {
      cwd: home,
      encoding: 'utf8' as const,
      timeout: payload.cliTimeoutMs,
      maxBuffer: payload.cliOutputLimitBytes,
    };
    const options = input === undefined ? baseOptions : { ...baseOptions, input };
    const result = spawnSync(opencodeBinary, [...args, '--standalone'], options);
    if (result.error !== undefined || result.status !== 0) {
      throw new Error('OpenCode auth CLI invocation failed');
    }

    return result.stdout;
  };
};

/**
 * Exports OpenCode's standalone auth store and returns the managed ChatGPT handle if present.
 * Returns `undefined` when the store is empty; throws on unexpected rows or malformed entries.
 */
const readManagedHandle = (
  run: OpenCodeRunner,
  handlePattern: RegExp,
  externalExpiryMs: number,
): string | undefined => {
  const rows = parseJson(run(['auth', 'export']));
  if (!Array.isArray(rows) || rows.length > 1) {
    throw new Error('Unexpected OpenCode auth export structure');
  }

  const entry: unknown = rows[0];
  if (entry === undefined) {
    return undefined;
  }

  return parseManagedAccess(entry, handlePattern, externalExpiryMs);
};

/**
 * Validates that an exported auth entry matches the managed metadata contract and returns its
 * validated access handle. Throws if structure, metadata, or handle format fails validation.
 */
const parseManagedAccess = (
  entry: unknown,
  handlePattern: RegExp,
  externalExpiryMs: number,
): string => {
  if (!isRecord(entry) || !isRecord(entry.value)) {
    throw new Error('OpenCode auth export entry is malformed');
  }

  const value = entry.value;
  if (!hasManagedMetadata(entry, value, externalExpiryMs)) {
    throw new Error('Existing OpenCode auth entry does not match managed record');
  }

  const access = value.access;
  if (typeof access !== 'string' || !handlePattern.test(access)) {
    throw new Error('Existing OpenCode auth entry handle is invalid');
  }

  return access;
};

/**
 * Checks whether an exported OpenCode credential record and its nested OAuth value match the fixed
 * metadata fields written by `importOpenCodeAuth`.
 */
const hasManagedMetadata = (
  entry: {
    readonly id?: unknown;
    readonly integrationID?: unknown;
    readonly active?: unknown;
  },
  value: {
    readonly type?: unknown;
    readonly methodID?: unknown;
    readonly refresh?: unknown;
    readonly expires?: unknown;
  },
  externalExpiryMs: number,
): boolean => {
  return (
    entry.id === CREDENTIAL_ID &&
    entry.integrationID === INTEGRATION &&
    entry.active === true &&
    value.type === 'oauth' &&
    value.methodID === METHOD &&
    value.refresh === '' &&
    value.expires === externalExpiryMs
  );
};
