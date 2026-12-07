import { checkOpenStateFile, checkStateFilesystem, systemToolPath } from '@agent-box/host-platform';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

import type { SmolvmHostLayout } from './host-layout.ts';
import type { MachineMount } from './machine-spec.ts';

import { checkStateDatabase } from './backend.ts';
import {
  hasMisplacedOwnership,
  isMountPath,
  RECORD_ATTACHMENT_FIELDS,
  RECORD_EGRESS_FIELDS,
} from './evidence-fields.ts';
import { hasUnexpectedHostRoutes } from './host-routes.ts';
import { isRecord, parseJson } from './json.ts';
import { TRANSCRIPT_OWNER } from './machine-spec.ts';

/**
 * Launch configuration filename written by `smolvm` inside a running machine's data directory.
 */
const AGENT_CONFIG = 'agent.config.json';

/**
 * Schema version required in `agent.config.json` before its fields are trusted.
 */
const AGENT_CONFIG_VERSION = 1;

/**
 * Strict machine name syntax validated before interpolating a name into the read-only SQLite
 * projection query.
 */
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/u;

/**
 * Maximum size in bytes accepted for a single SQLite projection response or `agent.config.json`
 * file.
 */
const EVIDENCE_BYTES = 64 * 1024;

/**
 * Timeout in milliseconds for the read-only `sqlite3` evidence query subprocess.
 */
const QUERY_TIMEOUT_MS = 5000;

/**
 * Public network and attachment settings read from a pinned smolvm record.
 */
export type MachineNetwork = {
  /**
   * Whether the machine is configured or launched with a network interface enabled.
   */
  readonly network: boolean;

  /**
   * Active network backend identifier (such as `virtio-net`), or `null` when unset.
   */
  readonly backend: string | null;

  /**
   * Exact host patterns recorded in the database (`=host`); empty for running-config snapshots.
   */
  readonly hosts: ReadonlyArray<string>;

  /**
   * CIDR ranges explicitly denied in the machine's egress rule list.
   */
  readonly deniedCidrs: ReadonlyArray<string>;

  /**
   * True when any non-deny egress rule or extra egress grant field is present.
   */
  readonly additionalEgress: boolean;

  /**
   * True when any unexpected host attachment (ports, sockets, disks, or agent forwarding) is
   * present.
   */
  readonly hostAttachments: boolean;

  /**
   * Read-write mounts whose ownership evidence matches the host's volume syntax.
   */
  readonly mounts: ReadonlyArray<MachineMount>;
};

/**
 * The next boot's settings and, for a running VM, the effective settings used at launch.
 */
export type MachineNetworkEvidence = {
  /**
   * Settings read from the machine's persisted SQLite record for the next boot.
   */
  readonly configured: MachineNetwork;

  /**
   * Effective launch settings from `agent.config.json` when the machine is running, or `undefined`
   * when stopped.
   */
  readonly running: MachineNetwork | undefined;
};

/**
 * Host paths and machine metadata needed to read both configured and running network evidence.
 */
type NetworkSource = Pick<
  SmolvmHostLayout,
  'os' | 'stateRoot' | 'databasePath' | 'vmRunRoot' | 'sqliteBinary'
> & {
  readonly name: string;
  readonly running: boolean;
  readonly dataDirectory: () => string;
};

/**
 * Reads the pinned backend's network settings and rejects absent, malformed or oversized evidence.
 */
export const readMachineNetwork = (source: NetworkSource): MachineNetworkEvidence => {
  try {
    if (!checkStateDatabase(source.databasePath, source.os)) {
      throw unavailable();
    }

    checkStateFilesystem(source.vmRunRoot, source.os);
    const configured = readConfiguration(source);
    const running = source.running ? readRunningNetwork(source) : undefined;
    return { configured, running };
  } catch (error) {
    // Keep the specific failure for diagnostics; the message itself stays uniform.
    throw unavailable(error);
  }
};

/**
 * Queries the pinned SQLite database read-only for the machine's persisted network and mount
 * configuration, throwing `unavailable()` on query or schema failure.
 */
const readConfiguration = (source: NetworkSource): MachineNetwork => {
  const { databasePath, sqliteBinary } = source;
  const sql = projection(source.name);
  pinnedPath(source.stateRoot, databasePath);
  const result = spawnSync(
    systemToolPath(sqliteBinary),
    ['-batch', '-readonly', '-safe', '-init', '/dev/null', '-noheader', '-list', databasePath, sql],
    {
      cwd: '/',
      env: { LANG: 'C.UTF-8' },
      encoding: 'utf8',
      timeout: QUERY_TIMEOUT_MS,
      maxBuffer: EVIDENCE_BYTES,
    },
  );
  if (result.error || result.status !== 0) {
    throw unavailable();
  }

  const record = parseJson(result.stdout);
  if (!isRecord(record)) {
    throw unavailable();
  }

  const rules = readRules(record.rules);
  const additionalEgress = rules.additionalEgress || readFieldCount(record.grants);
  return {
    network: readNetworkEnabled(record.network),
    backend: readBackend(record.backend),
    hosts: readStringList(record.hosts),
    deniedCidrs: rules.deniedCidrs,
    additionalEgress,
    hostAttachments: readFieldCount(record.attachments),
    mounts: readRecordMounts(record.mounts, record.owners, source.os),
  };
};

/**
 * Builds the read-only SQLite JSON projection for a validated machine name, rejecting records with
 * duplicate top-level keys or misplaced ownership fields.
 */
const projection = (name: string): string => {
  if (!MACHINE_NAME.test(name)) {
    throw unavailable();
  }

  // The record includes unrelated VM settings. Project only the facts used to verify policy.
  return [
    "SELECT json_object('network', data -> '$.network',",
    "  'backend', data -> '$.network_backend',",
    "  'hosts', data -> '$.dns_filter_hosts',",
    "  'rules', data -> '$.egress_rules',",
    "  'mounts', data -> '$.mounts',",
    "  'owners', coalesce(data -> '$.mount_owners', json_array()),",
    `  'grants', ${fieldCount(RECORD_EGRESS_FIELDS)},`,
    `  'attachments', ${fieldCount(RECORD_ATTACHMENT_FIELDS)})`,
    `FROM (SELECT CAST(data AS TEXT) AS data FROM vms WHERE name = '${name}')`,
    // JSON path lookup returns the first matching key. Ambiguous records cannot attest policy.
    'WHERE NOT EXISTS (SELECT 1 FROM json_each(data) GROUP BY key HAVING count(*) > 1)',
    "AND json_type(data, '$.recorded_ownership') IS NULL AND json_type(data, '$.owner') IS NULL;",
  ].join('\n');
};

/**
 * Renders a SQLite subquery counting how many named JSON fields are present and non-empty,
 * non-null, and non-false.
 */
const fieldCount = (fields: ReadonlyArray<string>): string => {
  const names = fields.map((field) => `'${field}'`).join(', ');
  return [
    '(SELECT count(*) FROM json_each(CAST(data AS TEXT))',
    ` WHERE key IN (${names}) AND CASE type`,
    " WHEN 'array' THEN json_array_length(value) > 0",
    " WHEN 'null' THEN 0 WHEN 'false' THEN 0 ELSE 1 END)",
  ].join('\n');
};

/**
 * Verifies the running machine's data directory under `vmRunRoot` and decodes its
 * `agent.config.json` into a `MachineNetwork` snapshot.
 */
const readRunningNetwork = (source: NetworkSource): MachineNetwork => {
  const directory = source.dataDirectory();
  if (!isAbsolute(directory) || !checkStateFilesystem(directory, source.os)) {
    throw unavailable();
  }

  const vmDirectory = realpathSync.native(directory);
  const root = pinnedPath(source.stateRoot, source.vmRunRoot);
  if (dirname(vmDirectory) !== root) {
    throw unavailable();
  }

  // smolvm records the exact machine name when it creates the run directory.
  if (readBoundedFile(join(vmDirectory, 'name'), source.os) !== source.name) {
    throw unavailable();
  }

  const path = join(vmDirectory, AGENT_CONFIG);
  const record = parseJson(readBoundedFile(path, source.os));
  if (!isRecord(record) || record.version !== AGENT_CONFIG_VERSION || !isRecord(record.resources)) {
    throw unavailable();
  }

  const resources = record.resources;
  const rules = readRules(resources.egress_rules);
  // smolvm records one host route per resolved allowed-host address in resources.allowed_cidrs;
  // only those are expected. Every other grant, here or at the top level, is extra egress.
  const additionalEgress =
    rules.additionalEgress ||
    hasUnexpectedHostRoutes(resources.allowed_cidrs, rules.deniedCidrs) ||
    hasPopulatedFields(resources, LAUNCH_RESOURCE_EGRESS_FIELDS) ||
    hasPopulatedFields(record, RECORD_EGRESS_FIELDS);
  return {
    network: readNetworkEnabled(resources.network),
    backend: readBackend(resources.network_backend),
    hosts: [],
    deniedCidrs: rules.deniedCidrs,
    additionalEgress,
    hostAttachments: hasAttachments(record, resources),
    mounts: readMountList(record.mounts).map((mount) => readLaunchMount(mount, source.os)),
  };
};

/**
 * A box has one transcript share. Builders and probes have none.
 */
const readMountList = (value: unknown): Array<unknown> => {
  if (!Array.isArray(value) || value.length > 1) {
    throw unavailable();
  }

  return value;
};

/**
 * A Linux transcript share needs exactly one owner at mount index zero. An omitted owner list
 * projects to an empty array, which is valid for plain shares and machines without mounts.
 */
const readRecordMounts = (
  value: unknown,
  owners: unknown,
  os: SmolvmHostLayout['os'],
): Array<MachineMount> => {
  const mounts = readMountList(value);
  const entries = readMountList(owners);
  if (os === 'linux' && mounts.length === 1) {
    const [tuple] = entries;
    if (
      !Array.isArray(tuple) ||
      tuple.length !== 3 ||
      tuple[0] !== 0 ||
      !isTranscriptOwner(tuple.slice(1))
    ) {
      throw unavailable();
    }
  } else if (entries.length !== 0) {
    throw unavailable();
  }

  return mounts.map(readRecordMount);
};

/**
 * Compares both numeric ids without coercion.
 */
const isTranscriptOwner = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  value[0] === TRANSCRIPT_OWNER &&
  value[1] === TRANSCRIPT_OWNER;

/**
 * The database stores a mount as `[host, guest, read_only]`.
 */
const readRecordMount = (value: unknown): MachineMount => {
  if (!Array.isArray(value)) {
    throw unavailable();
  }

  const fields: Array<unknown> = value;
  if (fields.length !== 3) {
    throw unavailable();
  }

  const [host, guest, readOnly] = fields;
  if (!isMountPath(host) || !isMountPath(guest) || readOnly !== false) {
    throw unavailable();
  }

  return { host, guest };
};

/**
 * Plain launch mounts contain no ownership metadata.
 */
const LAUNCH_MOUNT_FIELDS = new Set(['source', 'target', 'read_only', 'staged']);

/**
 * Linux adds both fields when the engine applies a recorded owner.
 */
const LINUX_LAUNCH_MOUNT_FIELDS = new Set([...LAUNCH_MOUNT_FIELDS, 'recorded_ownership', 'owner']);

/**
 * Checks the complete launch mount before exposing its paths to the box policy verifier.
 */
const readLaunchMount = (value: unknown, os: SmolvmHostLayout['os']): MachineMount => {
  const fields = os === 'linux' ? LINUX_LAUNCH_MOUNT_FIELDS : LAUNCH_MOUNT_FIELDS;
  if (!isRecord(value) || Object.keys(value).some((key) => !fields.has(key))) {
    throw unavailable();
  }

  if (os === 'linux' && (value.recorded_ownership !== true || !isTranscriptOwner(value.owner))) {
    throw unavailable();
  }

  const { source, target } = value;
  if (!isMountPath(source) || !isMountPath(target)) {
    throw unavailable();
  }

  if (value.read_only !== false || value.staged !== false) {
    throw unavailable();
  }

  return { host: source, guest: target };
};

/**
 * Allows the selected state root itself to be an alias. Its fixed evidence paths must resolve to
 * the expected locations below that root.
 */
const pinnedPath = (stateRoot: string, path: string): string => {
  const expected = join(realpathSync.native(stateRoot), relative(stateRoot, path));
  if (realpathSync.native(path) !== expected) {
    throw unavailable();
  }

  return expected;
};

/**
 * Opens a regular file without following symlinks and reads it as UTF-8, rejecting empty,
 * oversized, or concurrently growing files above `EVIDENCE_BYTES`.
 */
const readBoundedFile = (path: string, os: NetworkSource['os']): string => {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags);
  try {
    const info = checkOpenStateFile(path, os, fd);
    if (info.size < 1 || info.size > EVIDENCE_BYTES) {
      throw unavailable();
    }

    // Read one byte beyond the observed length so a growing file cannot bypass the cap.
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== info.size) {
      throw unavailable();
    }

    return bytes.toString('utf8', 0, info.size);
  } finally {
    closeSync(fd);
  }
};

/**
 * Egress grants checked by field in a running machine's `resources`; `allowed_cidrs` is validated
 * separately.
 */
const LAUNCH_RESOURCE_EGRESS_FIELDS = RECORD_EGRESS_FIELDS.filter(
  (field) => field !== 'allowed_cidrs',
);

/**
 * Decodes `egress_rules` into plain deny CIDRs and flags any non-deny or extra-field rule as
 * `additionalEgress`.
 */
const readRules = (value: unknown) => {
  const rules = readList(value);
  const deniedCidrs: Array<string> = [];
  let additionalEgress = false;
  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule.cidr !== 'string' || typeof rule.action !== 'string') {
      throw unavailable();
    }

    if (rule.action === 'deny' && Object.keys(rule).length === 2) {
      deniedCidrs.push(rule.cidr);
    } else {
      additionalEgress = true;
    }
  }

  return { deniedCidrs, additionalEgress };
};

/**
 * Checks `agent.config.json` and its `resources` section for misplaced ownership keys, missing
 * `ports` array, or any populated field in `RECORD_ATTACHMENT_FIELDS`.
 */
const hasAttachments = (record: unknown, resources: unknown): boolean => {
  if (
    !isRecord(record) ||
    !isRecord(resources) ||
    hasMisplacedOwnership(Object.keys(record)) ||
    hasMisplacedOwnership(Object.keys(resources)) ||
    !Array.isArray(record.ports)
  ) {
    throw unavailable();
  }

  return (
    hasPopulatedFields(record, RECORD_ATTACHMENT_FIELDS) ||
    hasPopulatedFields(resources, RECORD_ATTACHMENT_FIELDS)
  );
};

/**
 * Returns true if any listed field in a JSON object is present and populated (a non-empty array, or
 * a value other than `undefined`, `null`, or `false`).
 */
const hasPopulatedFields = (record: unknown, fields: ReadonlyArray<string>): boolean => {
  if (!isRecord(record)) {
    return false;
  }

  return fields.some((field) => {
    const value = record[field];
    return Array.isArray(value)
      ? value.length > 0
      : value !== undefined && value !== null && value !== false;
  });
};

/**
 * Normalizes an optional JSON array field, treating `null` and `undefined` as empty and rejecting
 * non-array values.
 */
const readList = (value: unknown): Array<unknown> => {
  if (value === null || value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw unavailable();
  }

  return value;
};

/**
 * Decodes an optional JSON array of strings, throwing `unavailable()` if any element is not a
 * string.
 */
const readStringList = (value: unknown): Array<string> => {
  return readList(value).map((entry) => {
    if (typeof entry !== 'string') {
      throw unavailable();
    }

    return entry;
  });
};

/**
 * Requires a strict boolean for the machine's `network` flag.
 */
const readNetworkEnabled = (value: unknown): boolean => {
  if (typeof value !== 'boolean') {
    throw unavailable();
  }

  return value;
};

/**
 * Decodes the optional `network_backend` string, returning `null` when absent or null.
 */
const readBackend = (value: unknown): string | null => {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== 'string') {
    throw unavailable();
  }

  return value;
};

/**
 * Decodes a non-negative SQLite `fieldCount` integer and returns true when at least one forbidden
 * field was populated.
 */
const readFieldCount = (value: unknown): boolean => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw unavailable();
  }

  return value > 0;
};

/**
 * Builds the uniform fail-closed error thrown whenever network evidence is missing, malformed, or
 * untrustworthy.
 */
const unavailable = (cause?: unknown): Error =>
  new Error('Could not verify smolvm network policy evidence.', { cause });
