/**
 * Narrows decoded JSON to a plain object. Arrays and null are rejected.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

/**
 * Decodes JSON text into `unknown`, so callers must narrow the result before reading it. Throws
 * `SyntaxError` on malformed input.
 */
export const parseJson = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  return value;
};

/**
 * Any value `JSON.parse` can produce.
 */
export type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | JsonObject;

/**
 * A decoded JSON object. Mutable, because config merges build their result in place.
 */
export type JsonObject = { [key: string]: JsonValue };

/**
 * Narrows a decoded value to `JsonValue` by checking every array item and object value.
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
 * Narrows a decoded value to a plain `JsonObject` whose values are all JSON. Arrays and null are
 * rejected.
 */
export const isJsonObject = (value: unknown): value is JsonObject => {
  return isRecord(value) && Object.values(value).every(isJsonValue);
};

/**
 * Reads a required string field from `raw`.
 */
export function str(raw: unknown, key: string): string {
  const value = optStr(raw, key);
  if (value === undefined) {
    throw new Error(`Expected string for ${key}`);
  }

  return value;
}

/**
 * Reads an optional string field from `raw`.
 */
export function optStr(raw: unknown, key: string): string | undefined {
  if (!isRecord(raw) || (raw[key] !== undefined && typeof raw[key] !== 'string')) {
    throw new Error(`Expected string for ${key}`);
  }

  return raw[key];
}

/**
 * Validates that `value` is an array of strings.
 */
export function strList(value: unknown, label: string): Array<string> {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`Expected string array for ${label}`);
  }

  return value.map(String);
}

/**
 * Reads a string field from `raw` and narrows it to one of the `allowed` literal values.
 */
export function oneOf<Value extends string>(
  raw: unknown,
  key: string,
  allowed: ReadonlyArray<Value>,
): Value {
  const value = str(raw, key);
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new Error(`Invalid value for ${key}`);
  }

  return match;
}
