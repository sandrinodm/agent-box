import type { UserInfo } from 'node:os';

import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { posix } from 'node:path';

import { lookupNss } from './nss.ts';

/**
 * Host identity used for filesystem ownership and installation roots.
 */
type Account = Pick<UserInfo<string>, 'uid' | 'gid' | 'username' | 'homedir'>;

/**
 * The all-ones UID/GID is reserved as a sentinel by POSIX APIs.
 */
const MAX_ID = 2 ** 32 - 2;

/**
 * A single record may contain neither delimiters from a second row nor undecodable bytes.
 */
const INVALID_RECORD = /[\n\0\uFFFD]/u;

/**
 * UID and GID travel across the native boundary as unsigned 32-bit integers.
 */
export function isAccountId(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= MAX_ID;
}

/**
 * Read Linux identity by effective UID. Darwin retains its native userInfo behavior.
 */
export function currentAccount(
  os = process.platform,
  uid = process.geteuid?.(),
  lookup = lookupNss,
): Account {
  if (os !== 'linux') {
    return userInfo();
  }

  if (isAccountId(uid)) {
    const account = decodeAccount(lookup(uid), uid);
    if (account) {
      return { ...account, homedir: resolvedHome(account.homedir) };
    }
  }

  throw new Error('Cannot identify the effective account through NSS.');
}

/**
 * A linked home (for example /home -> /data/home) is used by its real path, so trust roots such as
 * ~/.local match the paths a link-following walk reaches. Every component of that path is still
 * checked by whoever uses it as a root. A home that does not resolve stays as recorded.
 */
function resolvedHome(homedir: string): string {
  try {
    return realpathSync(homedir);
  } catch {
    return homedir;
  }
}

/**
 * Decode one keyed record and validate its home before using it as a trust root.
 */
function decodeAccount(output: string, uid: number): Account | undefined {
  const record = output.replace(/\n$/u, '');
  const fields = record.split(':');
  const [username, , id, group, , homedir] = fields;
  if (fields.length !== 7 || INVALID_RECORD.test(record) || !username || id !== String(uid)) {
    return undefined;
  }

  const gid = Number(group);
  if (String(gid) !== group || !isAccountId(gid)) {
    return undefined;
  }

  if (!homedir || !posix.isAbsolute(homedir) || posix.normalize(homedir) !== homedir) {
    return undefined;
  }

  return { username, uid, gid, homedir };
}
