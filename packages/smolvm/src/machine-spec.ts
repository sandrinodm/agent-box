import type { HostTarget } from '@agent-box/host-platform';

import { isAbsolute, normalize } from 'node:path';

import { isMountPath } from './evidence-fields.ts';

/**
 * The smolvm network backend that enforces host allow lists and denied address ranges.
 */
export const RESTRICTED_NETWORK_BACKEND = 'virtio-net';

/**
 * Virtual CPUs and memory given to a machine.
 */
export type MachineSize = {
  /**
   * Number of virtual CPU cores passed to `--cpus`.
   */
  readonly cpus: number;

  /**
   * Guest RAM allocation in mebibytes passed to `--mem`.
   */
  readonly memoryMib: number;
};

/**
 * Sizing for a box that runs an agent, and the default when a spec names no size.
 */
export const DEFAULT_MACHINE_SIZE: MachineSize = {
  /**
   * Four virtual CPUs for interactive agent workloads.
   */
  cpus: 4,

  /**
   * 4 GiB of guest RAM for agent processes and local build tools.
   */
  memoryMib: 4096,
};

/**
 * Sizing for short-lived machines that build an image or verify a credential.
 */
export const SMALL_MACHINE_SIZE: MachineSize = {
  /**
   * Two virtual CPUs for lightweight builder and probe VMs.
   */
  cpus: 2,

  /**
   * 1.5 GiB of guest RAM for image builds and credential probes.
   */
  memoryMib: 1536,
};

/**
 * Inputs accepted for a fresh machine. A pack must be a local absolute path.
 */
export type MachineSource = { readonly image: string } | { readonly from: string };

/**
 * A credential the backend substitutes for requests to one HTTPS host. The guest sees only an
 * opaque handle in the named environment variable.
 */
export type MachineBinding = {
  /**
   * Binding identifier passed to `smolvm` for creation, refresh, and removal.
   */
  readonly name: string;

  /**
   * Guest environment variable name that receives the opaque credential handle.
   */
  readonly env: string;

  /**
   * Exact lowercase DNS hostname to which the backend substitutes the real secret.
   */
  readonly host: string;
};

/**
 * Egress settings for a new machine. Callers validate hosts and bindings before building a spec;
 * the values are passed to smolvm as written.
 */
export type MachineNetworkSpec =
  | { readonly mode: 'off' }
  | {
      readonly mode: 'restricted';
      /**
       * Exact DNS names the guest may reach.
       */
      readonly hosts: ReadonlyArray<string>;
      /**
       * Address ranges denied even when an allowed name resolves into them.
       */
      readonly deniedCidrs: ReadonlyArray<string>;
      readonly credentials: ReadonlyArray<MachineBinding>;
    };

/**
 * A host directory shared read-write with the guest over virtiofs. smolvm records the canonical
 * host path, so `host` must already be canonical for a later exact comparison to succeed.
 */
export type MachineMount = {
  /**
   * Canonical absolute host directory path exported into the guest.
   */
  readonly host: string;

  /**
   * Normalized absolute mount point path inside the guest filesystem.
   */
  readonly guest: string;
};

/**
 * Everything smolvm needs to create a machine.
 */
export type MachineSpec = {
  /**
   * Base OCI image reference or local `.smolmachine` pack path to boot from.
   */
  readonly source: MachineSource;

  /**
   * Defaults to `DEFAULT_MACHINE_SIZE`.
   */
  readonly size?: MachineSize;

  /**
   * Key-value metadata written via `--label` flags and read back from `smolvm` status.
   */
  readonly labels: Readonly<Record<string, string>>;

  /**
   * Egress mode, allow-listed hosts, denied CIDRs, and credential bindings for the machine.
   */
  readonly network: MachineNetworkSpec;

  /**
   * Defaults to none.
   */
  readonly mounts?: ReadonlyArray<MachineMount>;
};

/**
 * Returns the form in which smolvm reports a host that was allowed by its exact name.
 */
export const exactHostPattern = (host: string): string => '=' + host;

/**
 * Renders the arguments of `smolvm machine create` that follow the state directory.
 */
export const createArgs = (
  os: HostTarget['os'],
  name: string,
  spec: MachineSpec,
): Array<string> => {
  const { source, size = DEFAULT_MACHINE_SIZE, labels, network, mounts = [] } = spec;
  if (mounts.length > 1) {
    throw new Error('A machine may share only its transcript directory.');
  }

  const sourceArgs = 'image' in source ? ['--image', source.image] : ['--from', source.from];
  return [
    '--name',
    name,
    ...sourceArgs,
    '--cpus',
    String(size.cpus),
    '--mem',
    String(size.memoryMib),
    ...networkArgs(network),
    ...mounts.flatMap((mount) => mountArgs(mount, os)),
    ...Object.entries(labels).flatMap(([label, value]) => labelArgs(label, value)),
  ];
};

/**
 * Renders the `smolvm machine update` arguments that set one label.
 */
export const labelArgs = (label: string, value: string): Array<string> => [
  '--label',
  `${label}=${value}`,
];

/**
 * The `smolvm machine update` invocations that take a machine offline, in order. On smolvm 1.37.0
 * `--no-net` alone keeps the host patterns inherited from creation, so the allow list is reset
 * first.
 */
export const DISABLE_NETWORK_UPDATES: readonly [ReadonlyArray<string>, ReadonlyArray<string>] = [
  ['--net', '--reset-allow-list'],
  ['--no-net'],
];

/**
 * Characters disallowed in `--volume` host and guest paths because `smolvm` parses colons and
 * commas as field delimiters and control characters could corrupt arguments.
 */
const MOUNT_SEPARATORS = /[:,\p{Cc}]/u;

/**
 * Numeric guest account and group used for the transcript share.
 */
export const TRANSCRIPT_OWNER = 1000;

/**
 * Validates a read-write share's host and guest paths and formats its `--volume` flag, appending
 * the Linux `uid`/`gid` ownership mapping when `os` is `linux`.
 */
const mountArgs = (mount: MachineMount, os: HostTarget['os']): Array<string> => {
  for (const path of [mount.host, mount.guest]) {
    if (!isMountPath(path)) {
      throw new Error('A machine mount path is empty or too long.');
    }

    if (!isAbsolute(path) || normalize(path) !== path || path === '/' || path.endsWith('/')) {
      throw new Error('A machine mount needs a normalized absolute path.');
    }

    if (MOUNT_SEPARATORS.test(path)) {
      throw new Error('A machine mount path cannot contain a colon, comma or control character.');
    }
  }

  const suffix = os === 'linux' ? `:uid=${TRANSCRIPT_OWNER},gid=${TRANSCRIPT_OWNER}` : '';
  return ['--volume', `${mount.host}:${mount.guest}${suffix}`];
};

/**
 * Renders the `--net`, allow-list, deny-CIDR, and `--credential` flags for a restricted network
 * spec, or an empty array when `network.mode` is `off`.
 */
const networkArgs = (network: MachineNetworkSpec): Array<string> => {
  if (network.mode === 'off') {
    return [];
  }

  const args = ['--net', '--net-backend', RESTRICTED_NETWORK_BACKEND];
  for (const host of network.hosts) {
    args.push('--allow-host-pattern', host);
  }

  for (const cidr of network.deniedCidrs) {
    args.push('--deny-cidr', cidr);
  }

  for (const { name, env, host } of network.credentials) {
    args.push('--credential', `${name}=${env}@${host}`);
  }

  return args;
};
