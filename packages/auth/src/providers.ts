import { decodeJson, isRecord } from '@agent-box/agent-api';
import { Buffer } from 'node:buffer';

import type { ProviderRuntime } from './provider-command.ts';
import type { SecretReference } from './references.ts';

import { MAX_PROVIDER_OUTPUT_BYTES, providerRuntime } from './provider-command.ts';
import { CONTROL_CHARACTER } from './references.ts';

/**
 * OS keyring service name under which `abx` stores and looks up generic passwords.
 */
const SERVICE = 'agent-box';

/**
 * Maximum UTF-8 byte length accepted for any single resolved secret value.
 */
const MAX_SECRET_BYTES = 8 * 1024;

/**
 * Pattern stripping a single trailing LF or CRLF from single-line provider output.
 */
const FINAL_NEWLINE = /\r?\n$/u;

/**
 * Fixed awk program passed to `op run` so only the requested `ABX_SECRET_<n>` environment variables
 * are printed as NUL-delimited records, failing if any named variable is missing.
 */
const PRINT_SELECTED_ENV = [
  'BEGIN { for (i = 1; i < ARGC; i++) {',
  'if (!(ARGV[i] in ENVIRON)) exit 1;',
  'printf "%s%c", ENVIRON[ARGV[i]], 0',
  '} }',
].join(' ');

/**
 * Strategy entry mapping one secret reference scheme to its batch resolver.
 */
type SecretProvider = {
  /**
   * Reference scheme discriminant handled by this provider.
   */
  readonly kind: SecretReference['kind'];

  /**
   * Resolves all references of `kind` in input order via `runtime`, throwing on invalid output.
   */
  readonly resolve: (references: Array<SecretReference>, runtime: ProviderRuntime) => Array<string>;
};

/**
 * Pairs a secret reference with its original caller index so per-provider batches can scatter
 * resolved values back into input order.
 */
type IndexedReference = {
  /**
   * Zero-based position in the caller's `references` array.
   */
  readonly index: number;

  /**
   * Parsed secret reference at `index`.
   */
  readonly reference: SecretReference;
};

/**
 * Resolves only selected references, in input order, or throws before returning any value.
 */
export const resolveSecrets = (
  references: Array<SecretReference>,
  runtime: ProviderRuntime = providerRuntime(),
): Array<string> => {
  const values: Array<string> = [];
  const indexed = references.map((reference, index) => ({ index, reference }));
  for (const provider of PROVIDERS) {
    const selection = indexed.filter(({ reference }) => reference.kind === provider.kind);
    if (selection.length === 0) {
      continue;
    }

    resolveProvider(provider, runtime, selection, values);
  }

  return references.map((_, index) => {
    const value = values[index];
    if (value === undefined) {
      throw invalidOutput();
    }

    return value;
  });
};

/**
 * Lets the OS password tool prompt on the terminal, keeping the value out of argv.
 */
export const storeKeyringSecret = (
  account: string,
  runtime: ProviderRuntime = providerRuntime(),
): void => {
  switch (runtime.platform) {
    case 'darwin':
      runtime.prompt({
        command: 'security',
        // security requires -w as the final argument for its no-echo password prompt.
        args: ['add-generic-password', '-s', SERVICE, '-a', account, '-U', '-w'],
      });
      break;
    case 'linux':
      runtime.prompt({
        command: 'secret-tool',
        args: ['store', '--label=agent-box', '--', 'service', SERVICE, 'account', account],
      });
      break;
    default:
      throw unsupportedKeyring();
  }
};

/**
 * Runs one provider's batch resolver, validates that every requested slot received a value, and
 * writes results into `values` at their original indices. Wraps provider failures in a sanitized
 * error naming only `provider.kind`.
 */
const resolveProvider = (
  provider: SecretProvider,
  runtime: ProviderRuntime,
  selection: Array<IndexedReference>,
  values: Array<string>,
): void => {
  if (provider.kind === 'systemd-creds' && runtime.platform !== 'linux') {
    throw new Error('The systemd-creds provider is available only on Linux.');
  }

  if (provider.kind === 'systemd-creds') {
    try {
      runtime.capture({ command: 'systemd-creds', args: ['--user', '--version'] });
    } catch {
      throw new Error('The systemd-creds provider requires a version supporting --user.');
    }
  }

  try {
    const resolved = provider.resolve(
      selection.map(({ reference }) => reference),
      runtime,
    );
    if (resolved.length !== selection.length) {
      throw invalidOutput();
    }

    for (const [offset, { index }] of selection.entries()) {
      const value = resolved[offset];
      if (value === undefined) {
        throw invalidOutput();
      }

      values[index] = value;
    }
  } catch {
    throw new Error(
      `The ${provider.kind} provider could not resolve the selected secret references.`,
    );
  }
};

/**
 * Resolves `keyring://` references via macOS `security` or Linux `secret-tool`.
 */
const resolveKeyring = (
  references: Array<SecretReference>,
  runtime: ProviderRuntime,
): Array<string> => {
  return references.map((reference) => {
    if (reference.kind !== 'keyring') {
      throw invalidOutput();
    }

    switch (runtime.platform) {
      case 'darwin':
        return singleLine(
          runtime.capture({
            command: 'security',
            args: ['find-generic-password', '-s', SERVICE, '-a', reference.account, '-w', '--'],
          }),
        );
      case 'linux':
        return singleLine(
          runtime.capture({
            command: 'secret-tool',
            args: ['lookup', '--', 'service', SERVICE, 'account', reference.account],
          }),
        );
      default:
        throw unsupportedKeyring();
    }
  });
};

/**
 * Resolves all `op://` references in a single `op run` invocation by binding each URI to an
 * `ABX_SECRET_<n>` variable and reading NUL-delimited output from `/usr/bin/awk`.
 */
const resolveOp = (references: Array<SecretReference>, runtime: ProviderRuntime): Array<string> => {
  const environment: Record<string, string> = {};
  const names: Array<string> = [];
  for (const [index, reference] of references.entries()) {
    if (reference.kind !== 'op') {
      throw invalidOutput();
    }

    const name = `ABX_SECRET_${index}`;
    environment[name] = reference.uri;
    names.push(name);
  }

  // The fixed program writes only the named values, even if op adds other environment variables.
  const output = runtime.capture({
    command: 'op',
    args: ['run', '--no-masking', '--', '/usr/bin/awk', PRINT_SELECTED_ENV].concat(names),
    environment,
  });
  if (!output.endsWith('\0') || Buffer.byteLength(output) > MAX_PROVIDER_OUTPUT_BYTES) {
    throw invalidOutput();
  }

  return output.slice(0, -1).split('\0').map(validateSecret);
};

/**
 * Resolves `pass://` (first line of `pass show`) and `gopass://` (`gopass show -o`) references.
 */
const resolvePass = (
  references: Array<SecretReference>,
  runtime: ProviderRuntime,
): Array<string> => {
  return references.map((reference) => {
    if (reference.kind === 'pass') {
      const output = runtime.capture({ command: 'pass', args: ['show', '--', reference.entry] });
      const firstLine = output.split('\n', 1)[0] ?? '';
      return validateSecret(firstLine);
    }

    if (reference.kind === 'gopass') {
      return singleLine(
        runtime.capture({
          command: 'gopass',
          args: ['show', '-o', '--', reference.entry],
        }),
      );
    }

    throw invalidOutput();
  });
};

/**
 * Resolves `sops://` references, decrypting each distinct file at most once per batch and reading
 * only top-level string keys from the decrypted JSON object.
 */
const resolveSops = (
  references: Array<SecretReference>,
  runtime: ProviderRuntime,
): Array<string> => {
  const documents = new Map<string, Map<string, string>>();
  return references.map((reference) => {
    if (reference.kind !== 'sops') {
      throw invalidOutput();
    }

    let document = documents.get(reference.file);
    if (document === undefined) {
      const output = runtime.capture({
        command: 'sops',
        args: ['decrypt', '--output-type=json', '--', reference.file],
      });
      const parsed: unknown = decodeJson(output);
      if (!isRecord(parsed)) {
        throw invalidOutput();
      }

      const entries = new Map<string, string>();
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          entries.set(key, value);
        }
      }

      document = entries;
      documents.set(reference.file, document);
    }

    const secret = document.get(reference.key);
    if (secret === undefined) {
      throw invalidOutput();
    }

    return validateSecret(secret);
  });
};

/**
 * Resolves `systemd-creds://` references by decrypting absolute file paths or reading named user
 * credentials via `systemd-creds --user`.
 */
const resolveSystemd = (
  references: Array<SecretReference>,
  runtime: ProviderRuntime,
): Array<string> => {
  return references.map((reference) => {
    if (reference.kind !== 'systemd-creds') {
      throw invalidOutput();
    }

    if (reference.nameOrFile.startsWith('/')) {
      return singleLine(
        runtime.capture({
          command: 'systemd-creds',
          args: ['--user', 'decrypt', '--', reference.nameOrFile, '-'],
        }),
      );
    }

    return singleLine(
      runtime.capture({
        command: 'systemd-creds',
        args: ['--user', '--newline=no', 'cat', '--', reference.nameOrFile],
      }),
    );
  });
};

/**
 * Strips one trailing newline from provider stdout and validates the remaining secret value.
 */
const singleLine = (output: string): string => {
  return validateSecret(output.replace(FINAL_NEWLINE, ''));
};

/**
 * Ensures a resolved secret is a non-empty string with no control characters and within
 * `MAX_SECRET_BYTES`, throwing `invalidOutput()` otherwise.
 */
const validateSecret = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARACTER.test(value)) {
    throw invalidOutput();
  }

  if (Buffer.byteLength(value) > MAX_SECRET_BYTES) {
    throw invalidOutput();
  }

  return value;
};

/**
 * Constructs a sanitized error thrown when a secret provider returns malformed, empty, or oversized
 * output.
 */
const invalidOutput = (): Error => {
  return new Error('The secret provider returned an invalid value.');
};

/**
 * Constructs the error thrown when `keyring://` is used on an OS other than macOS or Linux.
 */
const unsupportedKeyring = (): Error => {
  return new Error('The OS keyring is unsupported on this host.');
};

/**
 * Ordered registry of supported secret provider resolvers evaluated by `resolveSecrets`.
 */
const PROVIDERS: Array<SecretProvider> = [
  { kind: 'keyring', resolve: resolveKeyring },
  { kind: 'op', resolve: resolveOp },
  { kind: 'pass', resolve: resolvePass },
  { kind: 'gopass', resolve: resolvePass },
  { kind: 'sops', resolve: resolveSops },
  { kind: 'systemd-creds', resolve: resolveSystemd },
];
