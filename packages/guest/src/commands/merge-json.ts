import { join } from 'node:path';

import type { JsonObject } from '../json.ts';
import type { MergeJsonPayload } from '../types.ts';

import { guestHome, ownedDirectory, readOwnedFile, replaceFile } from '../files.ts';
import { isJsonObject, parseJson } from '../json.ts';

/**
 * Maximum size in bytes (`256 KiB`) permitted for both existing and merged guest JSON config files.
 */
const CONFIG_LIMIT_BYTES = 256 * 1024;

/**
 * Temporary sibling file prefix used when atomically replacing the target JSON config file.
 */
const STAGING_PREFIX = '.agent-box-';

/**
 * Permission bits (`0o077`) forbidden on directories listed in `privateDirectories`.
 */
const PRIVATE_DIRECTORY_FORBIDDEN = 0o077;

/**
 * Number of spaces used to pretty-print the serialized JSON output.
 */
const JSON_INDENT_SPACES = 2;

/**
 * Atomically merges adapter-owned fields into a guest-owned JSON config file below `$HOME`.
 * Enforces `requireEnv` before creating any directory, validates private directories with `0o077`,
 * keeps unchanged files untouched, and rejects symlinks, non-objects, type conflicts, or configs
 * larger than 256 KiB. Throws on any violation.
 */
export const mergeJson = (payload: MergeJsonPayload): void => {
  const home = guestHome();
  if (payload.requireEnv && !process.env[payload.requireEnv]) {
    throw new Error(`Required environment variable ${payload.requireEnv} is not set`);
  }

  const name = payload.path.at(-1);
  if (name === undefined || name.length === 0) {
    throw new Error('Config path must include a file name');
  }

  for (const parts of payload.privateDirectories ?? []) {
    ensureDirectories(home, parts, PRIVATE_DIRECTORY_FORBIDDEN);
  }

  const directory = ensureDirectories(home, payload.path.slice(0, -1), 0);
  const existing = readOwnedFile(join(directory, name), { maxBytes: CONFIG_LIMIT_BYTES });
  const current = existing === undefined ? undefined : parseExistingObject(existing.text);
  const defaults =
    payload.defaults === undefined ? {} : assertJsonObject(payload.defaults, 'defaults');
  const patch = assertJsonObject(payload.update, 'update');
  const updated = mergeObjects(current ?? defaults, patch);
  if (existing !== undefined && JSON.stringify(updated) === JSON.stringify(current)) {
    return;
  }

  const content = JSON.stringify(updated, null, JSON_INDENT_SPACES) + '\n';
  if (Buffer.byteLength(content) > CONFIG_LIMIT_BYTES) {
    throw new Error(`Merged config exceeds ${CONFIG_LIMIT_BYTES} bytes`);
  }

  replaceFile(directory, name, content, { prefix: STAGING_PREFIX, previous: existing?.stat });
};

/**
 * Walks and creates each path segment under `home` without following symlinks, verifying caller
 * ownership and rejecting any mode bits in `forbidden`. Returns the final directory path.
 */
const ensureDirectories = (
  home: string,
  parts: ReadonlyArray<string>,
  forbidden: number,
): string => {
  let current = home;
  for (const part of parts) {
    current = ownedDirectory(join(current, part), { create: true, forbidden });
  }

  return current;
};

/**
 * Validates that a payload field is a plain JSON object and throws an error naming `label` if not.
 */
const assertJsonObject = (value: unknown, label: string): JsonObject => {
  if (!isJsonObject(value)) {
    throw new Error(`Config ${label} must be a JSON object`);
  }

  return value;
};

/**
 * Decodes existing config file text and verifies that its root value is a plain JSON object. Throws
 * `SyntaxError` on malformed JSON or `Error` if the root is not an object.
 */
const parseExistingObject = (text: string): JsonObject => {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) {
    throw new Error('Existing JSON config must be an object');
  }

  return parsed;
};

/**
 * Recursively merges `patch` into a shallow copy of `current` using own property descriptors so
 * special keys such as `__proto__` cannot mutate object prototypes. Throws if `patch` tries to
 * merge an object into an existing non-object key.
 */
const mergeObjects = (current: JsonObject, patch: JsonObject): JsonObject => {
  const updated = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const previous = Object.hasOwn(current, key) ? current[key] : undefined;
    if (isJsonObject(value) && previous !== undefined && !isJsonObject(previous)) {
      throw new Error(`Cannot merge object into non-object config key ${key}`);
    }

    const merged = isJsonObject(value)
      ? mergeObjects(isJsonObject(previous) ? previous : {}, value)
      : value;
    // Define via descriptor so keys like `__proto__` stay own data properties.
    Object.defineProperty(updated, key, {
      value: merged,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return updated;
};
