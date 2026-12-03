import { accessSync, constants, lstatSync, readlinkSync } from 'node:fs';
import { posix } from 'node:path';

import type { HostTarget } from './index.ts';

import { hasOtherWriters } from './linux-permissions.ts';

/**
 * Only native host-login clients can declare an additional installation root.
 */
export type ExecutablePolicy =
  | { consumer: 'provider' }
  | { consumer: 'host-login'; client: string; declaredRoots?: ReadonlyArray<string> }
  | { consumer: 'engine' };

/**
 * POSIX operations used to inspect the path as the invoking account.
 */
export type ExecutableFilesystem = {
  /**
   * Reads ownership, permissions and file type without following the last component.
   */
  readonly lstatSync: (path: string) => { uid: number; gid: number; mode: number };

  /**
   * Returns the link contents verbatim, including relative components.
   */
  readonly readlinkSync: (path: string) => string;

  /**
   * Throws if the invoking account cannot access the executable with the requested mode.
   */
  readonly accessSync: (path: string, mode: number) => void;
};

/**
 * One explicit lookup. The caller controls search order and supplies the OS account identity.
 */
export type ExecutableLookup = {
  /**
   * Installation policy of the command's consumer.
   */
  readonly policy: ExecutablePolicy;

  /**
   * Native OS whose installation conventions apply.
   */
  readonly target: HostTarget;

  /**
   * Identity from the account database, independent of the child environment.
   */
  readonly account: Readonly<{ homedir: string; uid: number }>;

  /**
   * Absolute candidate directory selected by the caller.
   */
  readonly directory: string;

  /**
   * Defaults to the invoking process's filesystem.
   */
  readonly filesystem?: ExecutableFilesystem | undefined;
};

/**
 * Filesystem and authority selected for all components of a single walk.
 */
type PathTrust = {
  /**
   * Only this account and root may own a component.
   */
  uid: number;

  /**
   * Enables the macOS host-login mode rule on eligible Homebrew descendants.
   */
  homebrewAdmin: boolean;

  /**
   * Enables Linux-specific diagnostic details for executable lookups.
   */
  linux?: boolean;

  /**
   * Fixed distribution tools can traverse merged-/usr bin aliases.
   */
  systemTool?: boolean;

  /**
   * A single distribution-managed symlink may dispatch the fixed Linux awk helper.
   */
  alternative?: string | undefined;

  /**
   * Installation roots approved for this command.
   */
  roots: ReadonlyArray<string>;

  /**
   * Filesystem supplying each component's metadata.
   */
  fs: ExecutableFilesystem;
};

/**
 * Project the OS stat result onto the metadata used by the trust walk.
 */
const nativeFilesystem: ExecutableFilesystem = {
  /**
   * A link must be inspected before reading its destination.
   */
  lstatSync: (path) => {
    const stat = lstatSync(path);
    return { uid: stat.uid, gid: stat.gid, mode: stat.mode };
  },

  /**
   * Preserve the kernel's relative path operand.
   */
  readlinkSync: (path) => readlinkSync(path),

  /**
   * Account for execute restrictions beyond the file mode.
   */
  accessSync: (path, mode) => accessSync(path, mode),
};

/**
 * Bounds expansion of cyclic or excessively indirect symlinks.
 */
const MAX_LINKS = 40;

/**
 * A command is a single executable name in a fixed lookup directory.
 */
const COMMAND_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u;

/**
 * Homebrew's admin-group exception applies strictly below this directory.
 */
const HOMEBREW = '/opt/homebrew';

/**
 * Numeric group ID used by macOS for administrators.
 */
const MAC_ADMIN_GID = 80;

/**
 * POSIX file modes consist of a 16-bit type and permissions field.
 */
const MAX_MODE = 0xff_ff;

/**
 * At least one execute permission must be present before the OS access check.
 */
const EXECUTE_BITS = 0o111;

/**
 * Check one candidate, throwing on an unsupported location, missing entry or unsafe component.
 * Return its canonical path when the basename matches. A multicall executable needs the checked
 * launcher as argv[0] so that it dispatches the requested command.
 */
export function resolveExecutablePath(lookup: ExecutableLookup, name: string): string {
  const { account, directory, target } = lookup;
  if (
    (target.os !== 'darwin' && target.os !== 'linux') ||
    !unsignedInteger(account.uid) ||
    !absoluteDirectory(account.homedir)
  ) {
    throw new Error('Trusted executable lookup requires a known host and account.');
  }

  if (!COMMAND_NAME.test(name) || !absoluteDirectory(directory)) {
    throw new Error('Trusted executable lookup requires a command name and an absolute directory.');
  }

  const fs = lookup.filesystem ?? nativeFilesystem;
  const launcher = posix.join(directory, name);
  const canonical = walk(launcher, {
    roots: installationRoots(lookup, name),
    uid: account.uid,
    linux: target.os === 'linux',
    homebrewAdmin: target.os === 'darwin' && lookup.policy.consumer === 'host-login',
    fs,
    alternative:
      target.os === 'linux' &&
      lookup.policy.consumer === 'provider' &&
      name === 'awk' &&
      directory === '/usr/bin'
        ? '/etc/alternatives/awk'
        : undefined,
  });
  fs.accessSync(launcher, constants.X_OK);
  return posix.basename(canonical) === name ? canonical : launcher;
}

/**
 * Fixed launcher paths used by abx and the pinned smolvm wrapper.
 */
const SYSTEM_TOOLS = new Set([
  '/usr/bin/bash',
  '/usr/bin/env',
  '/usr/bin/readlink',
  '/usr/bin/git',
  '/usr/bin/getent',
  '/usr/bin/id',
  '/usr/bin/sqlite3',
  '/usr/bin/timeout',
  '/usr/bin/mkfifo',
  '/usr/bin/sha256sum',
  '/usr/bin/sleep',
  '/bin/sleep',
  '/usr/bin/rm',
  '/bin/rm',
  '/bin/sh',
  '/usr/bin/infocmp',
  '/usr/sbin/mkfs.ext4',
  '/sbin/mkfs.ext4',
]);

/**
 * On Linux, verify the full root-owned path under /usr. Return the original launcher so argv[0]
 * selects the correct applet even when multiple commands resolve to one executable.
 */
export function systemToolPath(
  path: string,
  os: string = process.platform,
  filesystem = nativeFilesystem,
): string {
  if (os === 'linux') {
    if (!SYSTEM_TOOLS.has(path)) {
      throw unsafe(path, 'not a fixed system tool');
    }

    walk(path, { uid: 0, fs: filesystem, homebrewAdmin: false, roots: ['/usr'], systemTool: true });
    filesystem.accessSync(path, constants.X_OK);
  }

  return path;
}

/**
 * Validate Linux child PATH directories and the kernel's fixed system ELF interpreter. Loader
 * aliases under /lib and /lib64 apply only to this check, never to client executable lookup.
 */
export function checkLinuxSystemPath(
  path: string,
  target: HostTarget,
  uid: number,
  filesystem = nativeFilesystem,
): void {
  const directory = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].includes(path);
  if (target.os === 'linux' && unsignedInteger(uid) && SYSTEM_TOOLS.has(path)) {
    systemToolPath(path, target.os, filesystem);
    return;
  }

  const loader =
    (target.arch === 'arm64' && path === '/lib/ld-linux-aarch64.so.1') ||
    (target.arch === 'x64' && path === '/lib64/ld-linux-x86-64.so.2');
  if (target.os !== 'linux' || !unsignedInteger(uid) || (!directory && !loader)) {
    throw unsafe(path);
  }

  let roots = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
  if (directory) {
    roots = path.endsWith('/sbin') ? ['/usr/sbin', '/sbin'] : ['/usr/bin', '/bin'];
  }

  walk(path, { uid: 0, fs: filesystem, homebrewAdmin: false, roots }, directory);
  filesystem.accessSync(path, constants.X_OK);
}

/**
 * Only normalized absolute directories can introduce lookup or account roots.
 */
function absoluteDirectory(path: string): boolean {
  return (
    posix.isAbsolute(path) &&
    !path.endsWith('/') &&
    posix.normalize(path) === path &&
    !path.includes('\0')
  );
}

/**
 * The engine's override can name its installed wrapper directly. Host-login helpers use only system
 * installations. An adapter declaration applies only to its own executable.
 */
function installationRoots(lookup: ExecutableLookup, name: string): ReadonlyArray<string> {
  const { policy, account, target, directory } = lookup;
  const brew = target.os === 'darwin' ? [HOMEBREW] : [];
  const local = posix.join(account.homedir, '.local');
  if (policy.consumer === 'engine') {
    const installs = [posix.join(account.homedir, '.smolvm'), '/opt/smolvm'];
    const bins = [local + '/bin', '/usr/local/bin', ...brew.map((root) => root + '/bin')];
    if (name !== 'smolvm' || ![...bins, ...installs].includes(directory)) {
      throw unsafe(
        directory,
        target.os === 'linux' ? 'expected a supported smolvm installation directory' : undefined,
      );
    }

    return [...bins, ...installs, ...brew];
  }

  const directories = ['/usr/bin', '/bin', ...brew.map((root) => root + '/bin'), '/usr/local/bin'];
  let roots: Array<string>;
  switch (policy.consumer) {
    case 'provider':
      roots = ['/usr/bin', '/bin', '/usr/local', ...brew];
      break;
    case 'host-login': {
      roots = ['/usr', '/bin', ...brew];
      if (name === policy.client) {
        const user =
          target.os === 'darwin' ? [local, posix.join(account.homedir, 'Library/pnpm')] : [local];
        directories.push(...user.map((root) => root + '/bin'));
        roots.push(...user);
        const pi = posix.join(account.homedir, '.pi');
        if (name === 'pi' && policy.declaredRoots?.includes(pi)) {
          roots.push(pi);
        }
      }

      break;
    }
    default:
      throw new Error('Unknown executable trust policy.');
  }

  if (!directories.includes(directory)) {
    throw unsafe(directory);
  }

  return roots;
}

/**
 * Tests containment on a component boundary for normalized, non-root trust roots.
 */
function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/');
}

/**
 * Walks the same components the kernel traverses. In particular, a link's '..' is applied after
 * inspecting the preceding directory, even when that directory was another link.
 */
function walk(launcher: string, trust: PathTrust, directory = false): string {
  const pending = launcher.split('/').toReversed();
  let current = '/';
  let links = 0;
  const root = checkedMode(current, trust);
  if ((root & constants.S_IFMT) !== constants.S_IFDIR) {
    throw unsafe(current);
  }

  while (pending.length > 0) {
    const part = pending.pop();
    if (!part || part === '.') {
      continue;
    }

    if (part === '..') {
      current = posix.dirname(current);
      continue;
    }

    const next = posix.join(current, part);
    const last = pending.length === 0;
    const kind = checkedComponent(next, last, trust, directory);
    if (kind === constants.S_IFLNK) {
      if (++links > MAX_LINKS) {
        throw unsafe(next);
      }

      const link = trust.fs.readlinkSync(next);
      if (!link || link.includes('\0')) {
        throw unsafe(next);
      }

      if (posix.isAbsolute(link)) {
        current = '/';
      }

      pending.push(...link.split('/').toReversed());
      continue;
    }

    if (last) {
      return next;
    }

    current = next;
  }

  throw unsafe(current);
}

/**
 * Ancestors may lead to a policy root. The leaf's parent must already be inside one, including when
 * the lookup directory itself resolves through a link.
 */
function checkedComponent(
  path: string,
  last: boolean,
  trust: PathTrust,
  directory: boolean,
): number {
  const alias = trust.alternative;
  if (alias && (path === alias || alias.startsWith(path + '/'))) {
    return checkedAlternative(path, alias, last, trust);
  }

  if (trust.systemTool && !last && (path === '/bin' || path === '/sbin')) {
    return checkedBinAlias(path, trust);
  }

  checkLocation(path, trust, last, directory);
  const mode = checkedMode(path, trust);
  const kind = mode & constants.S_IFMT;
  if (kind === constants.S_IFLNK) {
    return kind;
  }

  const eligible =
    last && !directory
      ? kind === constants.S_IFREG && (mode & EXECUTE_BITS) !== 0
      : kind === constants.S_IFDIR;
  if (!eligible) {
    throw unsafe(
      path,
      trust.systemTool ? 'expected a directory or regular executable file' : undefined,
    );
  }

  return kind;
}

/**
 * A merged-/usr bin alias may introduce the walk. Only its destination can hold the executable.
 */
function checkedBinAlias(path: string, trust: PathTrust): number {
  const kind = checkedMode(path, trust) & constants.S_IFMT;
  if (kind !== constants.S_IFLNK) {
    throw unsafe(path, 'expected a system symlink into /usr');
  }

  return kind;
}

/**
 * Allow traversal of ancestors leading to a root, and require file targets to reside below a root.
 */
function checkLocation(path: string, trust: PathTrust, last: boolean, directory: boolean): void {
  const { roots } = trust;
  const reason = trust.systemTool || trust.linux ? 'outside ' + roots.join(', ') : undefined;
  const parent = directory ? path : posix.dirname(path);
  if (last && !roots.some((root) => within(parent, root))) {
    throw unsafe(reason ? path : parent, reason);
  }

  if (!roots.some((root) => within(path, root) || within(root, path))) {
    throw unsafe(path, reason);
  }
}

/**
 * Debian dispatches /usr/bin/awk through this exact link. Its parents must be real directories.
 */
function checkedAlternative(path: string, alias: string, last: boolean, trust: PathTrust): number {
  const kind = checkedMode(path, trust) & constants.S_IFMT;
  if (last ? path === alias && kind === constants.S_IFLNK : kind === constants.S_IFDIR) {
    return kind;
  }

  throw unsafe(path);
}

/**
 * Symlink permission bits do not govern POSIX traversal. Its owner and containing directory control
 * the link, and every component of its destination is checked separately.
 */
function checkedMode(path: string, trust: PathTrust): number {
  const { uid, gid, mode } = trust.fs.lstatSync(path);
  if (!unsignedInteger(uid) || !unsignedInteger(gid) || !unsignedInteger(mode) || mode > MAX_MODE) {
    throw unsafe(path);
  }

  if (uid !== 0 && uid !== trust.uid) {
    const owner = trust.uid === 0 ? 'root' : 'root or UID ' + trust.uid;
    throw unsafe(path, trust.linux === false ? undefined : 'must be owned by ' + owner);
  }

  if ((mode & constants.S_IFMT) === constants.S_IFLNK) {
    return mode;
  }

  if (hasOtherWriters(mode) && !isHomebrewAdminPath(path, gid, mode, trust)) {
    throw unsafe(path, trust.linux === false ? undefined : 'writable by group or others');
  }

  return mode;
}

/**
 * Preserve the macOS host-login exception for group writes by Homebrew's admin group.
 */
function isHomebrewAdminPath(path: string, gid: number, mode: number, trust: PathTrust): boolean {
  return (
    trust.homebrewAdmin &&
    path.startsWith(HOMEBREW + '/') &&
    gid === MAC_ADMIN_GID &&
    (mode & constants.S_IWOTH) === 0
  );
}

/**
 * Reject missing or corrupt numeric metadata before bitwise permission checks.
 */
function unsignedInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Identify the failing component so the installation can be repaired.
 */
function unsafe(path: string, reason?: string): Error {
  return new Error(`Unsafe executable path: ${path}` + (reason ? ` (${reason})` : ''));
}
