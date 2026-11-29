import type { HostLoginClient } from '@agent-box/agent-api';
import type { HostTarget } from '@agent-box/host-platform';

import { currentAccount, resolveTrustedExecutable } from '@agent-box/host-platform';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Linux children search only the distribution's system bins. An explicitly resolved client or
 * helper may also be installed in a secure /usr/local/bin.
 */
export const LINUX_CHILD_PATH = '/usr/bin:/bin';

/**
 * Preserve the macOS native clients' system lookup and child environment order.
 */
export const DARWIN_BINS = ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'];

/**
 * The adapter declares roots for its own client only.
 */
export type HostLoginLookup = Pick<HostLoginClient, 'linuxPackage' | 'helper'> & {
  /**
   * Native executable name.
   */
  readonly owner: string;

  /**
   * Account-local installation roots supplied by this adapter.
   */
  readonly trustedRoots: ReadonlyArray<string>;

  /**
   * Native platform admitted at entry.
   */
  readonly target: HostTarget;
};

/**
 * Resolve a single executable in fixed lookup order, preserving the first trust failure for an
 * actionable install diagnostic. Account identity never comes from the subprocess environment.
 */
export function hostLoginBinary(
  command: HostLoginLookup,
  name = command.owner,
  fixedDirectories?: ReadonlyArray<string>,
): string {
  const account = currentAccount();
  const darwin = command.target.os === 'darwin';
  let unsafe = '';
  const bins =
    fixedDirectories ?? searchDirectories(darwin, name === command.owner, account.homedir);
  for (const directory of bins) {
    try {
      const path = resolveTrustedExecutable(
        {
          directory,
          target: command.target,
          account: { homedir: account.homedir, uid: account.uid },
          policy: {
            consumer: 'host-login',
            client: command.owner,
            declaredRoots: command.trustedRoots,
          },
        },
        name,
      );
      // Darwin clients have historically received the canonical script path, including in RPC argv.
      return darwin ? realpathSync(path) : path;
    } catch (error) {
      if (
        !unsafe &&
        error instanceof Error &&
        error.message.startsWith('Unsafe executable path: ')
      ) {
        unsafe = error.message;
      }
    }
  }

  const locations = darwin ? 'system, Homebrew or user' : 'system or user';
  const reason = !darwin && unsafe ? ' ' + unsafe : '';
  throw new Error(`Install ${name} in a trusted ${locations} binary directory.${reason}`);
}

/**
 * System helpers never search an account-local bin directory.
 */
function searchDirectories(darwin: boolean, client: boolean, home: string): Array<string> {
  const bins = darwin ? [...DARWIN_BINS] : ['/usr/bin', '/bin', '/usr/local/bin'];
  if (client) {
    bins.push(join(home, '.local/bin'));
    if (darwin) {
      bins.push(join(home, 'Library/pnpm/bin'));
    }
  }

  return bins;
}
