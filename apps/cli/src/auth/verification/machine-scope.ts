import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

import { GROUP_OR_OTHER_WRITE } from '../../private-files.ts';

/**
 * Linux encodes the machine ID as 128 bits of hexadecimal text.
 */
const LINUX_MACHINE_ID = /^[a-f0-9]{32}$/iu;

/**
 * Extract the quoted UUID property value from the platform device's IORegistry output.
 */
const MAC_UUID_PROPERTY = /^[ \t]*"IOPlatformUUID" = "([^"\r\n]*)"[ \t]*$/gmu;

/**
 * Validate the five hexadecimal groups that make up a platform UUID.
 */
const MAC_PLATFORM_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/**
 * Length of either identity after removing separators and a terminal newline.
 */
const MACHINE_ID_LENGTH = 32;

/**
 * A zero UUID does not supply a machine identity.
 */
const EMPTY_MACHINE_ID = '0'.repeat(MACHINE_ID_LENGTH);

/**
 * The operating system's machine ID lives outside the user's copyable state directory.
 */
const MACHINE_ID_FILE = '/etc/machine-id';

/**
 * The encoded Linux identity can have one trailing newline.
 */
const LINUX_MACHINE_ID_BYTES = MACHINE_ID_LENGTH + 1;

/**
 * Limit how long a credential check waits for the IORegistry subprocess.
 */
const IOREG_TIMEOUT_MS = 3000;

/**
 * Bound IORegistry output to the size needed for one platform device's properties.
 */
const IOREG_MAX_BYTES = 64 * 1024;

/**
 * Derives an application-specific SHA-256 scope from the running host's local identity. Returns
 * undefined when a trusted identity is unavailable and never returns its raw value.
 */
export function machineScope(): string | undefined {
  const os = process.platform;
  if (os !== 'darwin' && os !== 'linux') {
    return undefined;
  }

  try {
    const identity = os === 'darwin' ? macMachineId() : linuxMachineId();
    if (identity === undefined || identity === EMPTY_MACHINE_ID) {
      return undefined;
    }

    return createHash('sha256').update(`abx-receipt-machine-v1\n${os}\n${identity}`).digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * Read the UUID from the local platform device. Exactly one well-formed property is required.
 */
function macMachineId(): string | undefined {
  const result = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
    cwd: '/',
    env: {},
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: IOREG_TIMEOUT_MS,
    maxBuffer: IOREG_MAX_BYTES,
  });
  if (result.status !== 0 || result.error !== undefined) {
    return undefined;
  }

  const matches = Array.from(result.stdout.matchAll(MAC_UUID_PROPERTY));
  const uuid = matches[0]?.[1];
  if (matches.length !== 1 || uuid === undefined || !MAC_PLATFORM_UUID.test(uuid)) {
    return undefined;
  }

  return uuid.replaceAll('-', '').toLowerCase();
}

/**
 * Read the bounded, root-controlled machine ID without following an identity file symlink.
 */
function linuxMachineId(): string | undefined {
  const etc = lstatSync('/etc');
  if (!etc.isDirectory() || etc.uid !== 0 || (etc.mode & GROUP_OR_OTHER_WRITE) !== 0) {
    return undefined;
  }

  const descriptor = openSync(
    MACHINE_ID_FILE,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== 0 || (info.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      return undefined;
    }

    const buffer = Buffer.alloc(LINUX_MACHINE_ID_BYTES + 1);
    const size = readSync(descriptor, buffer, 0, buffer.length, null);
    if (size !== info.size) {
      return undefined;
    }

    const content = buffer.toString('utf8', 0, size);
    const identity = content.endsWith('\n') ? content.slice(0, -1) : content;
    if (identity.length !== MACHINE_ID_LENGTH || !LINUX_MACHINE_ID.test(identity)) {
      return undefined;
    }

    return identity.toLowerCase();
  } finally {
    closeSync(descriptor);
  }
}
