/**
 * Narrows decoded JSON to a plain object. Arrays and null are rejected.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/**
 * Object delimiters and complete JSON strings, including the colon after a member name. Matching
 * whole strings keeps quoted braces and escaped quotes out of the object stack.
 */
const JSON_MEMBERS = /[{}]|"(?:[^"\\]|\\.)*"(\s*:)?/gu;

/**
 * Parses engine evidence and refuses ambiguous object members, including escaped key spellings.
 */
export const parseJson = (text: string): unknown => {
  const value: unknown = JSON.parse(text);
  const objects: Array<Set<string>> = [];
  for (const [token, colon] of text.matchAll(JSON_MEMBERS)) {
    if (token === '{') {
      objects.push(new Set());
    } else if (token === '}') {
      objects.pop();
    } else if (colon) {
      const keys = objects.at(-1);
      const key: unknown = JSON.parse(token.slice(0, -colon.length));
      if (typeof key !== 'string' || keys === undefined || keys.has(key)) {
        throw new Error('smolvm returned ambiguous metadata.');
      }

      keys.add(key);
    }
  }

  return value;
};
