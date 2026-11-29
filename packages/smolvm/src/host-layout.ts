import type { HostTarget } from '@agent-box/host-platform';

import { currentAccount } from '@agent-box/host-platform';
import { isAbsolute } from 'node:path';

/**
 * Fixed system directories available to Linux smolvm and its helpers.
 */
const LINUX_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * The macOS helper search path includes the Homebrew e2fsprogs installation.
 */
const DARWIN_PATH = [
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/opt/homebrew/bin',
  '/opt/homebrew/opt/e2fsprogs/sbin',
  '/usr/local/bin',
].join(':');

/**
 * State operands and child environment selected together for one smolvm invocation.
 */
export type SmolvmHostLayout = {
  /**
   * Host OS that determines the volume syntax and ownership evidence.
   */
  readonly os: HostTarget['os'];

  /**
   * Effective root below which the engine keeps all evidence.
   */
  readonly stateRoot: string;

  /**
   * Optional absolute override passed to machine commands.
   */
  readonly stateDir: string | undefined;

  /**
   * Account home, trusted helper search path and stable locale for the engine.
   */
  readonly env: Readonly<{ HOME: string; PATH: string; LANG: string }>;

  /**
   * Database containing the named VM's configuration.
   */
  readonly databasePath: string;

  /**
   * Directory containing one direct child per VM's launch state.
   */
  readonly vmRunRoot: string;

  /**
   * System SQLite executable used for read-only evidence queries.
   */
  readonly sqliteBinary: '/usr/bin/sqlite3';
};

/**
 * Resolves the pinned engine's paths without reading or creating any engine state. The account
 * database supplies HOME independently of the invoking shell.
 */
export function resolveHostLayout(
  target: HostTarget,
  accountHome?: string,
  stateDir = process.env.ABX_SMOLVM_STATE_DIR,
): SmolvmHostLayout {
  if (stateDir !== undefined && !isAbsolute(stateDir)) {
    throw new Error('ABX_SMOLVM_STATE_DIR must be an absolute path.');
  }

  const home = accountHome ?? currentAccount().homedir;
  const linux = target.os === 'linux';
  const root = stateDir ?? home;
  const data = linux ? '.local/share' : 'Library/Application Support';
  const cache = linux ? '.cache' : 'Library/Caches';
  // Preserve symlink/.. traversal in the absolute operand smolvm itself receives.
  const prefix = root.endsWith('/') ? root : root + '/';
  return {
    os: target.os,
    stateRoot: root,
    stateDir,
    env: { HOME: home, PATH: linux ? LINUX_PATH : DARWIN_PATH, LANG: 'C.UTF-8' },
    databasePath: `${prefix}${data}/smolvm/server/smolvm.db`,
    vmRunRoot: `${prefix}${cache}/smolvm/vms`,
    sqliteBinary: '/usr/bin/sqlite3',
  };
}
