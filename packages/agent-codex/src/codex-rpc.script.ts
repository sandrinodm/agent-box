import { runCodexTokenHandshake } from './codex-rpc-client.ts';

/**
 * Entrypoint bundled into `codexTokenProgram` and executed via `node -e ... -- <binary> <refresh>`.
 */
const main = (): void => {
  const binary = process.argv[1];
  const refresh = process.argv[2] === 'true';
  if (binary === undefined || binary.length === 0) {
    process.exitCode = 1;
    return;
  }

  runCodexTokenHandshake(binary, refresh, {
    writeOutput: (output) => {
      process.stdout.write(output);
    },
    fail: () => {
      process.exitCode = 1;
    },
  });
};

main();
