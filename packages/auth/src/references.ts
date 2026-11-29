/**
 * Maximum accepted byte/character length for any secret reference URI.
 */
const MAX_REFERENCE_LENGTH = 1024;

/**
 * Minimum slash-separated path segments required for a 1Password `op://vault/item/field` URI.
 */
const OP_MINIMUM_SEGMENTS = 3;

/**
 * Matches an ASCII control character, which no reference or secret value may contain.
 */
export const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/**
 * Valid unpathed `systemd-creds` credential name.
 */
const SYSTEMD_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u;

/**
 * Valid OS keyring account identifier after the `keyring://` scheme.
 */
const KEYRING_ACCOUNT = /^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]*$/u;

/**
 * Scheme and location parts extracted from a raw secret reference URI.
 */
type SplitReference = {
  /**
   * Provider scheme prefix before `://`.
   */
  readonly scheme: string;

  /**
   * Provider-specific path or identifier following `://`.
   */
  readonly location: string;
};

/**
 * Host secret locations accepted by user configuration.
 */
export type SecretReference =
  | { readonly kind: 'keyring'; readonly account: string }
  | { readonly kind: 'op'; readonly uri: string }
  | { readonly kind: 'pass'; readonly entry: string }
  | { readonly kind: 'gopass'; readonly entry: string }
  | { readonly kind: 'sops'; readonly file: string; readonly key: string }
  | { readonly kind: 'systemd-creds'; readonly nameOrFile: string };

/**
 * Validates only the reference format. Provider access happens immediately before a VM starts.
 */
export const parseSecretReference = (raw: string): SecretReference => {
  const { scheme, location } = splitReference(raw);
  switch (scheme) {
    case 'keyring':
      if (!KEYRING_ACCOUNT.test(location)) {
        throw invalidReference();
      }

      return { kind: 'keyring', account: location };
    case 'op':
      if (!validEntry(location) || location.split('/').length < OP_MINIMUM_SEGMENTS) {
        throw invalidReference();
      }

      return { kind: 'op', uri: raw };
    case 'pass':
    case 'gopass':
      if (!validEntry(location)) {
        throw invalidReference();
      }

      return { kind: scheme, entry: location };
    case 'sops':
      return parseSopsReference(location);
    case 'systemd-creds':
      if (!SYSTEMD_NAME.test(location) && !validAbsolutePath(location)) {
        throw invalidReference();
      }

      return { kind: 'systemd-creds', nameOrFile: location };
    default:
      throw invalidReference();
  }
};

/**
 * Splits a raw secret reference into its scheme and location after checking length, control
 * characters, and surrounding whitespace. Throws when the URI structure is invalid.
 */
const splitReference = (raw: string): SplitReference => {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd < 1 || raw.length > MAX_REFERENCE_LENGTH || CONTROL_CHARACTER.test(raw)) {
    throw invalidReference();
  }

  const scheme = raw.slice(0, schemeEnd);
  const location = raw.slice(schemeEnd + '://'.length);
  if (location.length === 0 || location.trim() !== location) {
    throw invalidReference();
  }

  return { scheme, location };
};

/**
 * Parses a `sops://` location of the form `/abs/path#key` into a validated SOPS reference. Throws
 * if the file path is not absolute or the key fragment is missing or contains `#`.
 */
const parseSopsReference = (location: string): SecretReference => {
  const keyStart = location.indexOf('#');
  if (keyStart < 1) {
    throw invalidReference();
  }

  const file = location.slice(0, keyStart);
  const key = location.slice(keyStart + 1);
  if (!validAbsolutePath(file) || key.length === 0 || key.includes('#')) {
    throw invalidReference();
  }

  return { kind: 'sops', file, key };
};

/**
 * Reports whether `path` is a normalized absolute POSIX path with no traversal or empty segments.
 */
const validAbsolutePath = (path: string): boolean => {
  return path.startsWith('/') && validEntry(path.slice(1));
};

/**
 * Reports whether a slash-separated provider entry avoids leading dashes, backslashes, empty
 * segments, and `.` or `..` traversal components.
 */
const validEntry = (entry: string): boolean => {
  if (entry.startsWith('-') || entry.includes('\\')) {
    return false;
  }

  for (const segment of entry.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return false;
    }
  }

  return true;
};

/**
 * Builds the generic validation error thrown for malformed or unsupported secret references.
 */
const invalidReference = (): Error => {
  return new Error('Invalid secret reference. Use a supported provider URI.');
};
