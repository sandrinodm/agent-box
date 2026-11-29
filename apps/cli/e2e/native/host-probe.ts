import { renameSync, writeFileSync } from 'node:fs';

declare function spawnRenewalWorker(args: string, env: string): number;
declare function replaceProcess(args: string, env: string): number;
declare function spawnAndWait(args: string, env: string): number;
declare function acquireFileLock(path: string): number;
declare function releaseFileLock(descriptor: number): number;

/**
 * The install driver supplies a report path and, for the upgrade case, both rename operands.
 */
const [operation, file, installed, replacement] = process.argv.slice(2);
if (operation === undefined || file === undefined) {
  throw new Error('Missing probe operation or path');
}

/**
 * The child receipt identifies this executable and its explicitly supplied environment.
 */
const env = 'ABX_PROBE=installed-worker\0';
switch (operation) {
  case 'exec':
    process.exit(replaceProcess(file + '\0', env));
    break;
  case 'wait':
    process.exit(spawnAndWait(file + '\0', env));
    break;
  case 'lock': {
    const descriptor = acquireFileLock(file);
    process.exit(descriptor < 0 ? 1 : releaseFileLock(descriptor));
    break;
  }
  case 'launch':
    if (installed !== undefined && replacement !== undefined) {
      renameSync(replacement, installed);
    }

    process.exit(spawnRenewalWorker(['host-probe', 'worker', file, ''].join('\0'), env));
    break;
  case 'worker':
    writeFileSync(file, process.env.ABX_PROBE ?? 'missing');
    break;
  default:
    throw new Error('Unknown probe operation');
}
