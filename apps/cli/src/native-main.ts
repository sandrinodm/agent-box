import { isAccountId, enableCompiledNss, restrictOtherWriters } from '@agent-box/host-platform';

declare function lookupNativeAccount(uid: number): number;

if (process.platform === 'linux') {
  enableCompiledNss();
  const [command, database, key] = process.argv.slice(2);
  // Ordinary CLI invocations always pass through the host gate and command dispatcher.
  if (process.argv0 === '/proc/self/exe' && command === '_nss') {
    const id = Number(key);
    if (String(id) !== key || !isAccountId(id) || process.argv.length !== 5) {
      process.exit(1);
    }

    if (database === 'passwd' && id === process.geteuid?.()) {
      process.exit(lookupNativeAccount(id));
    }

    process.exit(1);
  }

  // Linux state checks reject group-writable paths. smolvm inherits this umask, so its machine
  // directories stay verifiable under a user-private group umask such as 0002.
  restrictOtherWriters();
}

await import('./main.ts');
