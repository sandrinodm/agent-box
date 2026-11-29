import { decodeJson, isRecord } from '@agent-box/agent-api';

/**
 * Any JSON value parsed from a command's `--json` output for test assertions.
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

/**
 * Narrows a decoded value recursively into `JsonValue` without type assertions.
 */
function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toJsonValue);
  }

  if (isRecord(value)) {
    const entries: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      entries[key] = toJsonValue(entry);
    }

    return entries;
  }

  throw new TypeError(`Unexpected non-JSON value of type ${typeof value}.`);
}

/**
 * Parses the JSON a command printed into a typed `JsonValue`. Throws `SyntaxError` on malformed
 * JSON.
 */
export const parseJsonOutput = (text: string): JsonValue => toJsonValue(decodeJson(text));
