import type { HostTarget } from '@agent-box/host-platform';

import {
  checkLinuxElf,
  checkLinuxSystemPath,
  hasOtherWriters,
  isUnprivileged,
  resolveTrustedExecutable,
} from '@agent-box/host-platform';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * The upstream 1.37.0 wrapper uses /usr/bin/env bash, readlink and fixed sibling paths.
 */
const WRAPPER_SHA256 = 'b67b25f363403e19deceb6897e5a4d94be30a079f8cb751372782f17fc99003a';

/**
 * Bound the hash input to the published wrapper size.
 */
const WRAPPER_BYTES = 2402;

/**
 * Bound the metadata walk even for malformed installations.
 */
const MAX_INSTALL_ENTRIES = 100_000;

/**
 * Host library names shipped for the pinned Linux runtime.
 */
const LIBRARIES = ['libkrun.so', 'libkrun.so.2', 'libkrunfw.so', 'libkrunfw.so.5'];

/**
 * Check the selected Linux release and its host interpreters before starting any part of it.
 */
export function checkLinuxInstall(path: string, home: string, target: HostTarget): void {
  const uid = process.geteuid?.();
  if (uid === undefined || !isUnprivileged(uid)) {
    throw new Error('smolvm requires a known unprivileged effective user ID on Linux.');
  }

  const account = { homedir: home, uid };
  const directory = dirname(path);
  if (path !== join(directory, 'smolvm')) {
    throw unsafe(path, 'expected a launcher named smolvm');
  }

  const wrapper = resolveTrustedExecutable(
    { target, account, directory, policy: { consumer: 'engine' } },
    'smolvm',
  );
  const root = dirname(wrapper);
  if (!expectedRoots(home).includes(root)) {
    throw unsafe(wrapper, 'expected the wrapper under ~/.smolvm or /opt/smolvm');
  }

  if (
    realpathSync(wrapper) !== wrapper ||
    lstatSync(wrapper).size !== WRAPPER_BYTES ||
    createHash('sha256').update(readFileSync(wrapper)).digest('hex') !== WRAPPER_SHA256
  ) {
    throw unsafe(wrapper, 'expected the unmodified smolvm 1.37.0 release wrapper');
  }

  checkTree(root, uid);
  const executable = join(root, 'smolvm-bin');
  if (!lstatSync(executable).isFile()) {
    throw unsafe(executable);
  }

  accessSync(executable, constants.X_OK);
  checkLinuxElf(executable, target, uid);
  for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    checkLinuxSystemPath(dir, target, uid);
  }

  for (const name of ['env', 'bash', 'readlink']) {
    const helper = '/usr/bin/' + name;
    checkLinuxSystemPath(helper, target, uid);
    checkLinuxElf(helper, target, uid);
  }
}

/**
 * Inspect every host-side directory entry. Guest symlinks are data interpreted in the guest.
 */
function checkTree(root: string, uid: number): void {
  const guest = join(root, 'agent-rootfs');
  const lib = join(root, 'lib');
  const pending = [root];
  let count = 0;
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const info = lstatSync(path);
    if (++count > MAX_INSTALL_ENTRIES) {
      throw unsafe(path, 'installation exceeds the entry limit');
    }

    if (info.uid !== 0 && info.uid !== uid) {
      throw unsafe(path, 'must be owned by root or the invoking account');
    }

    if (info.isSymbolicLink()) {
      checkLink(path, guest, lib);
    } else if (hasOtherWriters(info.mode)) {
      throw unsafe(path, 'writable by group or others');
    } else if (info.isDirectory()) {
      for (const child of readdirSync(path)) {
        pending.push(join(path, child));
      }
    } else if (!info.isFile()) {
      throw unsafe(path);
    }
  }

  checkGuestAgent(guest);
  for (const name of LIBRARIES) {
    const library = join(lib, name);
    if (!statSync(library).isFile()) {
      throw unsafe(library);
    }
  }
}

/**
 * Guest links use the guest namespace. Only same-directory sonames may link on the host.
 */
function checkLink(path: string, guest: string, lib: string): void {
  const link = readlinkSync(path);
  if (path.startsWith(guest + '/')) {
    const destination = link.startsWith('/') ? join(guest, link) : join(dirname(path), link);
    if (destination !== guest && !destination.startsWith(guest + '/')) {
      throw unsafe(path);
    }

    return;
  }

  if (dirname(path) !== lib || !link || basename(link) !== link || link === '.' || link === '..') {
    throw unsafe(path);
  }

  if (!statSync(path).isFile()) {
    throw unsafe(path);
  }
}

/**
 * The host must never follow a guest link to locate its required agent.
 */
function checkGuestAgent(guest: string): void {
  let parent = guest;
  for (const part of ['', 'usr', 'local', 'bin']) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) {
      throw unsafe(parent);
    }
  }

  const agent = join(parent, 'smolvm-agent');
  if (!lstatSync(agent).isFile()) {
    throw unsafe(agent);
  }

  accessSync(agent, constants.X_OK);
  const sbin = join(guest, 'sbin');
  if (!lstatSync(sbin).isDirectory()) {
    throw unsafe(sbin);
  }

  const init = join(sbin, 'init');
  if (!lstatSync(init).isSymbolicLink() || readlinkSync(init) !== '/usr/local/bin/smolvm-agent') {
    throw unsafe(init);
  }
}

/**
 * Identify the component that must be repaired or reinstalled.
 */
function unsafe(
  path: string,
  reason = 'restore this entry from the verified smolvm release',
): Error {
  return new Error(`Unsafe or incomplete smolvm installation: ${path} (${reason})`);
}

/**
 * The install roots a resolved wrapper may live in. A linked home (for example /home -> /data/home)
 * resolves ~/.smolvm to its real path, so both spellings are accepted.
 */
function expectedRoots(home: string): Array<string> {
  const roots = [join(home, '.smolvm'), '/opt/smolvm'];
  return [...roots, ...roots.flatMap((root) => resolvedRoot(root))];
}

/**
 * Returns the real path of an install root, or nothing when it does not exist.
 */
function resolvedRoot(root: string): Array<string> {
  try {
    return [realpathSync(root)];
  } catch {
    return [];
  }
}
