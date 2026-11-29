/**
 * Narrows decoded JSON to a plain object. Arrays and null are rejected.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/**
 * Any value `JSON.parse` can produce. Decoded input typed this way still has to be narrowed before
 * use, but callers get a concrete contract instead of `unknown`.
 */
export type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject;

/**
 * A decoded JSON object. Values may be `undefined` so object literals with optional fields, such as
 * test fixtures, also fit; `JSON.parse` itself never produces them.
 */
export type JsonObject = { readonly [key: string]: JsonValue | undefined };

/**
 * Narrows a decoded value to `JsonValue` by checking every array item and object value, so it
 * rejects functions, symbols and other values `JSON.parse` never returns.
 */
export const isJsonValue = (value: unknown): value is JsonValue => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  return isJsonObject(value);
};

/**
 * Narrows a decoded value to a plain `JsonObject`. Arrays and null are rejected.
 */
export const isJsonObject = (value: unknown): value is JsonObject => {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => entry === undefined || isJsonValue(entry))
  );
};

/**
 * Decodes JSON text into `unknown`, so callers must narrow the result before reading it. This is
 * the one place `JSON.parse` is called; it throws `SyntaxError` on malformed input.
 */
export const decodeJson = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  return value;
};

/**
 * Decodes newline-delimited JSON from untrusted output after trimming surrounding whitespace. By
 * default one malformed or blank line rejects the whole output and the result is undefined. With
 * `skip`, malformed lines are dropped and the result is always an array.
 */
export const parseJsonLines = (
  output: string,
  malformed: 'reject' | 'skip' = 'reject',
): Array<unknown> | undefined => {
  const values: Array<unknown> = [];
  for (const line of output.trim().split('\n')) {
    try {
      values.push(decodeJson(line));
    } catch {
      if (malformed === 'reject') {
        return undefined;
      }
    }
  }

  return values;
};
