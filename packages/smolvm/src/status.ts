import {
  hasMisplacedOwnership,
  isMountPath,
  STATUS_ATTACHMENT_FIELDS,
  STATUS_EGRESS_FIELDS,
} from './evidence-fields.ts';
import { isRecord, parseJson } from './json.ts';

/**
 * Namespace prefix for smolvm labels owned by agent-box; labels without this prefix are dropped
 * during status decoding.
 */
const MANAGED_LABEL_PREFIX = 'agent-box.';

/**
 * Lifecycle states agent-box acts on. Anything else smolvm reports decodes to `unknown`, so a check
 * for a specific state fails closed.
 */
export type MachineState = 'created' | 'running' | 'stopped' | 'unknown';

/**
 * Public credential binding metadata. Secret values never appear in status.
 */
export type MachineCredential = {
  /**
   * Identifier for the credential binding in smolvm, typically the provider name.
   */
  readonly name: string;

  /**
   * Guest environment variable name that receives the placeholder token (`env_var` in status).
   */
  readonly env: string;

  /**
   * Destination hostnames authorized to receive the substituted secret from smolvm's proxy.
   */
  readonly hosts: ReadonlyArray<string>;

  /**
   * True when the binding also injects a custom header (`set_header`) or rewrites request bodies
   * (`body: true`), granting authority beyond a standard bearer token.
   */
  readonly extraAuthority: boolean;
};

/**
 * A host directory shared with the machine as status reports it. `mode` is smolvm's access mode, or
 * `unexpected` when the entry carries fields this decoder does not know.
 */
export type MachineShare = {
  /**
   * Non-empty host directory path reported by smolvm, bounded to 4095 UTF-8 bytes.
   */
  readonly host: string;

  /**
   * Non-empty mount target path inside the guest, bounded to 4095 UTF-8 bytes.
   */
  readonly guest: string;

  /**
   * Access mode reported by smolvm (such as `rw`), or `'unexpected'` if the entry contained
   * unrecognized keys.
   */
  readonly mode: string;
};

/**
 * The subset of smolvm's status needed to identify and safely start a managed box.
 */
export type MachineStatus = {
  /**
   * Unique smolvm machine name used to address the VM in CLI commands.
   */
  readonly name: string;

  /**
   * Normalized lifecycle state; any unrecognized value from smolvm maps to `'unknown'` so callers
   * fail closed.
   */
  readonly state: MachineState;

  /**
   * The state exactly as smolvm printed it, for display only. Escape it before printing.
   */
  readonly reportedState: string;

  /**
   * Filtered key-value map containing only `agent-box.*` labels from the machine metadata.
   */
  readonly labels: Readonly<Record<string, string>>;

  /**
   * Whether smolvm has networking enabled for the machine.
   */
  readonly network: boolean;

  /**
   * Combined list of `allowed_hosts` and `allowed_host_patterns` reported for outbound egress.
   */
  readonly hosts: ReadonlyArray<string>;

  /**
   * Decoded credential bindings attached to the machine, without secret values.
   */
  readonly credentials: ReadonlyArray<MachineCredential>;

  /**
   * Non-negative integer count of host mounts reported by smolvm; validated to match
   * `sharedFolders.length`.
   */
  readonly mounts: number;

  /**
   * Host-to-guest directory shares decoded from `shared_folders`, one per reported mount.
   */
  readonly sharedFolders: ReadonlyArray<MachineShare>;

  /**
   * Number of published host-to-guest port forwards reported by smolvm; policy verification
   * requires zero.
   */
  readonly ports: number;

  /**
   * True if status reports any non-empty egress grant outside the host allowlist (such as CIDR,
   * UDP, or private-network rules).
   */
  readonly additionalEgress: boolean;

  /**
   * True if status reports any extra host attachment such as disks, sockets, port mappings, or
   * forwarded SSH/Docker agents.
   */
  readonly hostAttachments: boolean;
};

/**
 * Decodes one machine from status or list output. Throws when a required field is missing or has
 * the wrong type.
 */
export const decodeStatus = (value: unknown): MachineStatus => {
  if (!isRecord(value)) {
    throw invalidStatus();
  }

  const {
    name,
    state,
    labels,
    network,
    allowed_hosts,
    allowed_host_patterns,
    credentials,
    mounts,
    ports,
    shared_folders,
  } = value;
  if (typeof name !== 'string' || typeof state !== 'string' || typeof network !== 'boolean') {
    throw invalidStatus();
  }

  if (!isRecord(labels) || !Array.isArray(credentials)) {
    throw invalidStatus();
  }

  if (
    typeof mounts !== 'number' ||
    !Number.isSafeInteger(mounts) ||
    mounts < 0 ||
    typeof ports !== 'number' ||
    !Number.isSafeInteger(ports) ||
    ports < 0
  ) {
    throw invalidStatus();
  }

  if (hasMisplacedOwnership(Object.keys(value))) {
    throw invalidStatus();
  }

  return {
    name,
    state: decodeState(state),
    reportedState: state,
    network,
    mounts,
    sharedFolders: decodeShares(shared_folders, mounts),
    ports,
    labels: decodeLabels(labels),
    hosts: [...decodeHosts(allowed_hosts), ...decodeHosts(allowed_host_patterns)],
    credentials: credentials.map(decodeCredential),
    additionalEgress: reportsSettings(value, STATUS_EGRESS_FIELDS),
    hostAttachments: reportsSettings(value, STATUS_ATTACHMENT_FIELDS),
  };
};

/**
 * Recognizes smolvm's JSON error for a machine that does not exist.
 */
export const isMissingMachine = (stderr: string): boolean => {
  try {
    const value = parseJson(stderr);
    return isRecord(value) && isRecord(value.error) && value.error.code === 'NOT_FOUND';
  } catch {
    return false;
  }
};

/**
 * Maps a raw smolvm state string to a known lifecycle state, collapsing any unrecognized or
 * differently cased value to `'unknown'`.
 */
const decodeState = (state: string): MachineState => {
  switch (state) {
    case 'created':
    case 'running':
    case 'stopped':
      return state;
    default:
      return 'unknown';
  }
};

/**
 * Returns true if any listed field in a decoded status object is present and active (a non-empty
 * array, or a value other than `undefined`, `null`, `false`, or `0`).
 */
const reportsSettings = (record: unknown, fields: ReadonlyArray<string>): boolean => {
  if (!isRecord(record)) {
    return false;
  }

  return fields.some((field) => {
    const value = record[field];
    if (Array.isArray(value)) {
      return value.length > 0;
    }

    return value !== undefined && value !== null && value !== false && value !== 0;
  });
};

/**
 * Exhaustive set of keys allowed on a `shared_folders` entry before its mode is downgraded to
 * `'unexpected'`.
 */
const SHARE_FIELDS = new Set(['host', 'guest', 'mode']);

/**
 * Decodes `shared_folders` and verifies its length matches the reported `mounts` count. Throws on
 * non-array input, length mismatch, or invalid mount paths.
 */
const decodeShares = (value: unknown, count: number): Array<MachineShare> => {
  if (!Array.isArray(value) || value.length !== count) {
    throw invalidStatus();
  }

  const raw: Array<unknown> = value;
  return raw.map((entry) => {
    if (!isRecord(entry)) {
      throw invalidStatus();
    }

    const { host, guest, mode } = entry;
    if (!isMountPath(host) || !isMountPath(guest) || typeof mode !== 'string') {
      throw invalidStatus();
    }

    const known = Object.keys(entry).every((key) => SHARE_FIELDS.has(key));
    return { host, guest, mode: known ? mode : 'unexpected' };
  });
};

/**
 * Decodes one entry from the status `credentials` array and flags bindings that configure custom
 * headers or body substitution. Throws when required fields are missing or mistyped.
 */
const decodeCredential = (value: unknown): MachineCredential => {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.env_var !== 'string') {
    throw invalidStatus();
  }

  return {
    name: value.name,
    env: value.env_var,
    hosts: decodeHosts(value.hosts),
    extraAuthority:
      value.set_header !== undefined ||
      (value.body !== undefined && value.body !== false && value.body !== null),
  };
};

/**
 * Validates that every label value is a string and returns only entries under the `agent-box.`
 * prefix. Throws on non-object input or non-string values.
 */
const decodeLabels = (value: unknown): MachineStatus['labels'] => {
  if (!isRecord(value)) {
    throw invalidStatus();
  }

  const labels: Record<string, string> = {};
  for (const [key, label] of Object.entries(value)) {
    if (typeof label !== 'string') {
      throw invalidStatus();
    }

    if (key.startsWith(MANAGED_LABEL_PREFIX)) {
      labels[key] = label;
    }
  }

  return labels;
};

/**
 * Decodes an optional array of hostnames or host patterns, treating `undefined` as an empty list
 * and throwing on non-array input or non-string elements.
 */
const decodeHosts = (value: unknown): Array<string> => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw invalidStatus();
  }

  const hosts: Array<string> = [];
  const raw: Array<unknown> = value;
  for (const host of raw) {
    if (typeof host !== 'string') {
      throw invalidStatus();
    }

    hosts.push(host);
  }

  return hosts;
};

/**
 * Constructs the standard error thrown whenever smolvm status JSON fails structural or type
 * validation.
 */
const invalidStatus = (): Error => {
  return new Error('smolvm returned invalid machine metadata.');
};
