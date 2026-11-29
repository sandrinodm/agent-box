import type { HostTarget } from '@agent-box/host-platform';

import {
  currentAccount,
  checkLinuxElf,
  hasOtherWriters,
  systemToolPath,
} from '@agent-box/host-platform';
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { HostLoginLookup } from '../../platform/host-login.ts';

import { hostLoginBinary } from '../../platform/host-login.ts';
import { isMissingFile } from '../../private-files.ts';

/**
 * Only the pinned npm entrypoints and their plain Node shebang are interpreted.
 */
const NODE_SHEBANG = '#!/usr/bin/env node\n';

/**
 * Bound filesystem work even for a damaged or unexpectedly large installation.
 */
const MAX_PACKAGE_ENTRIES = 100_000;

/**
 * Version managers can themselves be installed below an otherwise trusted user prefix.
 */
const VERSION_MANAGER = /\/(?:\.?nvm|\.?asdf|\.?nodenv|\.?volta|fnm|mise|n\/versions)(?:\/|$)/u;

/**
 * Verify code loaded from disk before even asking a Linux launcher for its version.
 */
export function checkLinuxClient(binary: string, command: HostLoginLookup): void {
  const path = realpathSync(binary);
  const modules = checkInstallTree(path);

  if (!isNodeLauncher(path)) {
    checkLinuxElf(path, command.target, currentAccount().uid);
    return;
  }

  const pkg = command.linuxPackage;
  if (!pkg || modules === -1 || !path.endsWith('/node_modules/' + pkg.name + '/' + pkg.entry)) {
    throw unsafeInstall(path);
  }

  const manifest = join(path.slice(0, -pkg.entry.length), 'package.json');
  if (!lstatSync(manifest).isFile()) {
    throw unsafeInstall(manifest);
  }

  // A second, higher node_modules directory could supply a missing or optional dependency.
  checkModuleAncestors(path.slice(0, modules));
  checkLinuxNative(systemToolPath('/usr/bin/env', command.target.os), command.target);
  // The shebang uses PATH. Never continue past an unsafe first node to another candidate.
  checkLinuxNative(hostLoginBinary(command, 'node', ['/usr/bin']), command.target);
}

/**
 * Distinguish the pinned Node shebang without loading the complete client.
 */
function isNodeLauncher(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const header = Buffer.alloc(NODE_SHEBANG.length);
    readSync(fd, header, 0, header.length, 0);
    return header.toString() === NODE_SHEBANG;
  } finally {
    closeSync(fd);
  }
}

/**
 * Helpers must be real native programs. Refuse recursive shebang dispatch or a custom ELF loader.
 */
export function checkLinuxNative(path: string, target: HostTarget): void {
  checkInstallTree(realpathSync(path));
  checkLinuxElf(path, target, currentAccount().uid);
}

/**
 * A direct binary in an installation bin directory is a single-file install. For package launchers,
 * check their siblings too, including hoisted dependencies of a global npm install.
 */
function checkInstallTree(path: string): number {
  if (VERSION_MANAGER.test(path)) {
    throw unsafeInstall(path);
  }

  const modules = path.indexOf('/node_modules/');
  if (modules !== -1) {
    checkPackageTree(path.slice(0, modules) + '/node_modules');
    return modules;
  }

  const parent = dirname(path);
  const { homedir } = currentAccount();
  const local = join(homedir, '.local');
  if (!['/usr/bin', '/bin', '/usr/local/bin', local + '/bin'].includes(parent)) {
    const pi = join(homedir, '.pi');
    const prefixes = [local, pi, '/usr/local', '/usr', '/bin'];
    const prefix = prefixes.find((root) => path.startsWith(root + '/'));
    if (!prefix) {
      throw unsafeInstall(path);
    }

    const [area, name] = parent.slice(prefix.length + 1).split('/');
    if (area && name && ['lib', 'libexec', 'share'].includes(area)) {
      checkPackageTree(join(prefix, area, name));
    } else if (area) {
      checkPackageTree(join(prefix, area));
    }
  }

  return modules;
}

/**
 * Walk the canonical installation directory without following links. A contained link may refer
 * only to components independently visited by this walk. Never use a symlink to traverse outside
 * it.
 */
function checkPackageTree(root: string): void {
  const uid = currentAccount().uid;
  const pending = [root];
  let count = 0;
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const info = lstatSync(path);
    if (++count > MAX_PACKAGE_ENTRIES || (info.uid !== 0 && info.uid !== uid)) {
      throw unsafeInstall(path);
    }

    if (info.isSymbolicLink()) {
      checkPackageLink(path, root);
    } else if (hasOtherWriters(info.mode)) {
      throw unsafeInstall(path);
    } else if (info.isDirectory()) {
      for (const child of readdirSync(path)) {
        pending.push(join(path, child));
      }
    } else if (!info.isFile()) {
      throw unsafeInstall(path);
    }
  }
}

/**
 * Npm bin links can contain '..'. Check each prefix before applying the next component so an
 * intermediate link cannot redirect the kernel outside the package tree.
 */
function checkPackageLink(path: string, root: string): void {
  const link = readlinkSync(path);
  if (link.startsWith('/')) {
    throw unsafeInstall(path);
  }

  let current = dirname(path);
  for (const part of link.split('/')) {
    current = join(current, part);
    if (
      (current !== root && !current.startsWith(root + '/')) ||
      lstatSync(current).isSymbolicLink()
    ) {
      throw unsafeInstall(path);
    }
  }
}

/**
 * A self-contained npm installation has no fallback module trees above its prefix.
 */
function checkModuleAncestors(prefix: string): void {
  for (let parent = dirname(prefix); ; parent = dirname(parent)) {
    const path = join(parent, 'node_modules');
    try {
      lstatSync(path);
    } catch (error) {
      if (!isMissingFile(error)) {
        throw error;
      }

      if (parent === '/') {
        return;
      }

      continue;
    }

    throw unsafeInstall(path);
  }
}

/**
 * Name the installation component only. Native stdout and stderr remain private.
 */
function unsafeInstall(path: string): Error {
  return new Error(`Unsafe Linux host-login installation: ${path}`);
}
