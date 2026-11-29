import { runCli } from './app.ts';
import { VERSION } from './commands/help-reference.ts';
import { checkHome, homeLayout } from './home.ts';
import { hostFileLocks } from './lock.ts';
import { recordDiagnostic, startDiagnostics } from './output/diagnostics.ts';
import { reportFailure } from './output/report-failure.ts';

declare function spawnRenewalWorker(args: string, env: string): number;
declare function replaceProcess(argvBlock: string, envBlock: string): number;
declare function spawnAndWait(argvBlock: string, envBlock: string): number;
declare function acquireFileLock(path: string): number;
declare function releaseFileLock(descriptor: number): number;
declare function beginWizardTerminal(): number;
declare function endWizardTerminal(): number;
declare function readWizardKey(textMode: number): number;
declare function wizardTerminalColumns(): number;
declare function wizardTerminalRows(): number;
declare function wizardClickColumn(): number;
declare function wizardClickRow(): number;
declare function writeWizardTerminal(message: string): number;
declare function waitWizardEnter(): number;
declare function startProgress(lead: string, label: string, color: number): number;
declare function printProgress(text: string): number;
declare function stopProgress(): number;

/**
 * The dispatcher and failure reporter interpret the same host and guest arguments.
 */
const commandArgs = process.argv.slice(2);
try {
  const status = runCli(commandArgs, {
    startDiagnostics: () =>
      startDiagnostics(() => {
        const home = checkHome();
        return homeLayout(home) === null ? undefined : home;
      }, VERSION),
    spawnWorker: (args, env) => spawnRenewalWorker(args, env),
    replace: (argv, env) => replaceProcess(argv, env),
    spawnWait: (argv, env) => spawnAndWait(argv, env),
    lock: hostFileLocks({
      acquire: (path) => acquireFileLock(path),
      release: (descriptor) => {
        releaseFileLock(descriptor);
      },
    }),
    ticker: {
      start: (lead, label, color) => {
        startProgress(lead, label, color ? 1 : 0);
      },
      print: (text) => {
        printProgress(text);
      },
      stop: () => {
        stopProgress();
      },
    },
    terminal: {
      begin: () => beginWizardTerminal() === 1,
      end: () => {
        endWizardTerminal();
      },
      readKey: (textMode) => readWizardKey(textMode ? 1 : 0),
      columns: () => wizardTerminalColumns(),
      rows: () => wizardTerminalRows(),
      clickColumn: () => wizardClickColumn(),
      clickRow: () => wizardClickRow(),
      write: (message) => {
        if (writeWizardTerminal(message) !== 0) {
          throw new Error('Unable to write to the wizard terminal.');
        }
      },
      waitForEnter: () => {
        waitWizardEnter();
      },
    },
  });
  recordDiagnostic({ event: 'exit', status });
  process.exit(status);
} catch (error) {
  process.exit(reportFailure(error, { argv: commandArgs }));
}
