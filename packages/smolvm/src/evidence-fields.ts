/**
 * Smolvm describes a machine in three places, and each has its own field names: status output, the
 * database record that holds the settings for the next boot, and the configuration a running
 * machine was launched with. These lists name the fields in each that would give a machine more
 * than agent-box configures: egress beyond the allowed hosts, or a path, port, socket or device
 * shared with the host. A listed field that is present and not empty, null or false fails
 * verification. The lists target the release pinned by `SUPPORTED_VERSION`; review all of them when
 * that version changes.
 *
 * A box's read-write transcript directory is the one configured attachment. Status reports its
 * paths and mode. The database and launch decoders also check the platform's ownership fields
 * before the verifier compares the share with the box's recorded paths.
 */

/**
 * Egress grants looked for in `smolvm machine status --json` and `smolvm machine ls --json`.
 */
export const STATUS_EGRESS_FIELDS: ReadonlyArray<string> = [
  'allowed_cidrs',
  'allowed_udp',
  'allow_udp',
  'allow_private',
  'use_host_proxy',
];

/**
 * Host attachments looked for in status output. Mounts and ports are numeric counts there and are
 * checked separately, so they are not listed.
 */
export const STATUS_ATTACHMENT_FIELDS: ReadonlyArray<string> = [
  'staged_mounts',
  'remote_volumes',
  'disks',
  'cache_disks',
  'serial_devices',
  'port_mappings',
  'auto_ports',
  'published_sockets',
  'mounted_sockets',
  'mount_sockets',
  'expose_sockets',
  'socket_mounts',
  'exposed_sockets',
  'ssh_agent',
  'docker_socket',
];

/**
 * Egress grants looked for in the machine record of smolvm's SQLite database and in the
 * `agent.config.json` of a running machine (where `allowed_cidrs` appears under `resources`).
 */
export const RECORD_EGRESS_FIELDS: ReadonlyArray<string> = [
  'allowed_cidrs',
  'allowed_udp',
  'allow_udp',
  'allow_private',
  'use_host_proxy',
];

/**
 * Host attachments looked for in the database record and in the `agent.config.json` of a running
 * machine. Both hold ports as lists, so that name is included. Their `mounts` lists are decoded
 * separately.
 */
export const RECORD_ATTACHMENT_FIELDS: ReadonlyArray<string> = [
  'staged_mounts',
  'remote_volumes',
  'ports',
  'port_mappings',
  'auto_ports',
  'published_sockets',
  'mounted_sockets',
  'exposed_sockets',
  'expose_sockets',
  'mount_sockets',
  'socket_mounts',
  'disks',
  'cache_disks',
  'serial_devices',
  'ssh_agent',
  'docker_socket',
];

/**
 * Maximum encoded path on the supported hosts, excluding the terminating NUL.
 */
const MAX_MOUNT_PATH_BYTES = 4095;

/**
 * Checks the path type and size before a reported share is compared with the canonical paths.
 */
export const isMountPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= MAX_MOUNT_PATH_BYTES;

/**
 * Ownership metadata belongs in the indexed database list or in a Linux launch mount.
 */
export const hasMisplacedOwnership = (keys: ReadonlyArray<string>): boolean =>
  keys.some((key) => key === 'mount_owners' || key === 'owner' || key === 'recorded_ownership');
