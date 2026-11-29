import { spawnSync } from 'node:child_process';

import { systemToolPath } from './trusted-executable.ts';

/**
 * Debian and Ubuntu ship the glibc NSS query tool at this system path.
 */
const GETENT = '/usr/bin/getent';

/**
 * Cap NSS account record output.
 */
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

/**
 * Bound a request to an unavailable directory service.
 */
const LOOKUP_TIMEOUT_MS = 5000;
let compiled = false;

/**
 * The standalone CLI has its own libc lookup entry point in the running executable.
 */
export function enableCompiledNss(): void {
  compiled = true;
}

/**
 * NSS modules can consult their environment. Look up the account by UID with a clean environment
 * and cwd.
 */
export function lookupNss(uid: number): string {
  const executable = compiled ? '/proc/self/exe' : systemToolPath(GETENT, 'linux');
  const key = String(uid);
  const args = compiled ? ['_nss', 'passwd', key] : ['passwd', key];
  const result = spawnSync(executable, args, {
    cwd: '/',
    env: {},
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: LOOKUP_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_RECORD_BYTES,
  });
  if (result.error || result.status !== 0) {
    throw new Error('Host account database lookup failed.');
  }

  return result.stdout;
}
