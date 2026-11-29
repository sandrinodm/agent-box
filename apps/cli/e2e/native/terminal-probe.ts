import { readSync } from 'node:fs';

import { KEY_CLICK, KEY_EOF, KEY_RESIZE } from '../../src/commands/wizard/tty.ts';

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
 * The driver sends q as a raw terminal byte.
 */
const QUIT = 'q'.charCodeAt(0);

/**
 * Selects the native cleanup path exercised by this process.
 */
const [operation] = process.argv.slice(2);

/**
 * A failed native call is observable as a nonzero probe exit.
 */
function requireSuccess(success: boolean): void {
  if (!success) {
    throw new Error('Native terminal operation failed');
  }
}

/**
 * Reports dimensions read from the native viewport cache.
 */
function reportViewport(): void {
  writeWizardTerminal(`size ${wizardTerminalRows()} ${wizardTerminalColumns()}\n`);
}

/**
 * Drive reads until the test requests cleanup or a signal ends the session.
 */
function runWizardProbe(): void {
  requireSuccess(beginWizardTerminal() === 1);
  reportViewport();

  for (;;) {
    const key = readWizardKey(0);
    if (key === QUIT && operation === 'atexit') {
      return;
    }

    if (key === KEY_RESIZE) {
      reportViewport();
      continue;
    }

    if (key === QUIT || key === KEY_EOF) {
      endWizardTerminal();
      return;
    }

    if (key === KEY_CLICK) {
      writeWizardTerminal(`click ${wizardClickRow()} ${wizardClickColumn()}\n`);
    } else {
      writeWizardTerminal(`key ${key}\n`);
    }
  }
}

if (operation === 'wait-enter') {
  writeWizardTerminal('ready\n');
  requireSuccess(waitWizardEnter() === 0);
  writeWizardTerminal('done\n');
} else if (operation === 'ticker') {
  requireSuccess(startProgress('ticker: ', 'working', 0) === 0);
  requireSuccess(readFromTerminal() === 's\n');
  requireSuccess(stopProgress() === 0);
  requireSuccess(printProgress('stopped\n') === 0);
  requireSuccess(readFromTerminal() === 'q\n');
} else {
  runWizardProbe();
}

/**
 * Read a one-letter command and its newline in canonical mode.
 */
function readFromTerminal(): string {
  const bytes = Buffer.alloc(2);
  const length = readSync(0, bytes, 0, bytes.length, null);
  return bytes.toString('utf8', 0, length);
}
