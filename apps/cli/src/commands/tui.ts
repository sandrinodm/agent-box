import { escapeOutput } from '@agent-box/smolvm';
import { readSync } from 'node:fs';

import type { Command, CommandContext } from './command.ts';
import type { TuiController, TuiNotice, TuiOutcome } from './tui/model.types.ts';
import type { SnapshotOptions } from './tui/snapshot.ts';
import type { ExpectedTarget, TuiSnapshot } from './tui/tui.types.ts';
import type { TuiFrame } from './tui/view.ts';
import type { WizardTty } from './wizard/tty.ts';

import { checkHome } from '../home.ts';
import { formatError } from '../output/errors.ts';
import { endActivity, failActivity } from '../output/progress.ts';
import { usesColor } from '../output/style.ts';
import { NO_GIT_FLAG } from './command.ts';
import { createTui, needsRenewalProbe, needsSessionProbe } from './tui/model.ts';
import { readTuiSnapshot } from './tui/snapshot.ts';
import { verifyWorkspaceTarget } from './tui/target-guard.ts';
import { renderTui } from './tui/view.ts';
import { UsageError } from './usage-error.ts';
import { KEY_CLICK } from './wizard/tty.ts';

/**
 * Primary usage line for `abx tui`.
 */
const TUI_USAGE = 'abx tui';

/**
 * Explicit scratch-mode usage line for `abx tui`.
 */
const SCRATCH_TUI_USAGE = `abx ${NO_GIT_FLAG} tui`;

/**
 * Standard input descriptor read when pausing on the main screen.
 */
const STDIN_FD = 0;

/**
 * Standard output descriptor checked for terminal color support.
 */
const STDOUT_FD = 1;

/**
 * Prompt printed on the main screen after an output-heavy command finishes.
 */
const PAUSE_PROMPT = '\nPress Enter to return to abx… ';

/**
 * Newline byte ending a pause prompt on cooked stdin.
 */
const RETURN_BYTE = 10;

/**
 * Carriage-return byte ending a pause prompt on cooked stdin.
 */
const CARRIAGE_RETURN_BYTE = 13;

/**
 * Optional hooks for testing the TUI event loop without blocking on stdin.
 */
export type RunTuiOptions = {
  /**
   * Waits for user acknowledgement after an interactive or output-heavy command finishes.
   */
  pause?: (() => void) | undefined;

  /**
   * Overrides ANSI color detection in tests.
   */
  color?: boolean | undefined;

  /**
   * Verifies that the target workspace still matches the snapshot before dispatching a command.
   */
  verifyTarget?: ((target: ExpectedTarget) => void) | undefined;
};

/**
 * Runtime dependencies passed into a single TUI loop iteration.
 */
type LoopRuntime = {
  /**
   * Alternate-screen terminal driver.
   */
  terminal: WizardTty;

  /**
   * CLI command dispatcher for attach and maintenance actions.
   */
  dispatch: CommandContext['dispatch'];

  /**
   * Snapshot loader called on startup and refreshes.
   */
  loadSnapshot: (options?: SnapshotOptions) => TuiSnapshot;

  /**
   * Pause handler invoked after output-heavy commands.
   */
  pause: () => void;

  /**
   * Target workspace guard invoked before dispatching workspace-scoped commands.
   */
  verifyTarget: (target: ExpectedTarget) => void;

  /**
   * Whether ANSI colors are enabled for rendering.
   */
  color: boolean;

  /**
   * Tears down the alternate screen if currently active.
   */
  endScreen: () => void;

  /**
   * Re-enters the alternate screen after a suspended command completes.
   */
  beginScreen: () => boolean;
};

/**
 * Result of executing one decoded TUI outcome inside the event loop.
 */
type StepResult =
  | {
      /**
       * Keeps the event loop running with the newly rendered frame.
       */
      kind: 'continue';

      /**
       * Latest rendered frame and hit-tester.
       */
      frame: TuiFrame;
    }
  | {
      /**
       * Terminates the TUI loop with the given process exit code.
       */
      kind: 'exit';

      /**
       * Exit status returned to the CLI dispatcher.
       */
      status: number;
    };

/**
 * Interactive full-environment terminal interface for boxes, sessions, auth, images and workspaces.
 */
export const tuiCommand: Command = createTuiCommand();

/**
 * Constructs the `abx tui` command definition.
 */
function createTuiCommand(): Command {
  return {
    name: 'tui',
    summary: 'Open the interactive TUI for the current repo and full abx environment.',
    usage: [TUI_USAGE, SCRATCH_TUI_USAGE],
    flags: [],
    terminal: 'always',
    notes: [
      'Running bare abx in an interactive terminal opens this TUI automatically.',
      'Inside a Git checkout or scratch directory it opens on 1 Repo; elsewhere (such as $HOME) it opens on 2 All.',
      'Press 1–5 to switch between Repo, All Boxes, Sessions, Auth and System; Tab switches sub-tabs.',
      'Attaching to a box hands off the terminal directly via execve so resizing and dtach work natively.',
      'Maintenance actions suspend the TUI, run the matching abx command, and return to a refreshed view.',
    ],
    examples: ['abx', TUI_USAGE, SCRATCH_TUI_USAGE],
    run: (args, context) => {
      if (args.positionals.length > 0) {
        throw new UsageError('Use abx tui by itself. See abx help tui.');
      }

      return runTui(
        context.terminal,
        context.dispatch,
        (options) => readTuiSnapshot(context, options),
        { verifyTarget: (target) => verifyWorkspaceTarget(checkHome(), target) },
      );
    },
  };
}

/**
 * Drives the interactive TUI event loop, suspending and re-entering the alternate screen around
 * maintenance commands and restoring it before interactive box handoff.
 */
export function runTui(
  terminal: WizardTty | undefined,
  dispatch: CommandContext['dispatch'],
  loadSnapshot: (options?: SnapshotOptions) => TuiSnapshot,
  options: RunTuiOptions = {},
): number {
  if (terminal === undefined || !terminal.begin()) {
    throw new Error('abx tui requires a terminal. Use abx help or abx help --json.');
  }

  let active = true;
  const runtime: LoopRuntime = {
    terminal,
    dispatch,
    loadSnapshot,
    pause:
      options.pause ?? (() => (terminal.waitForEnter ? terminal.waitForEnter() : waitForEnter())),
    verifyTarget: options.verifyTarget ?? (() => undefined),
    color: options.color ?? usesColor(STDOUT_FD),
    endScreen: () => {
      if (active) {
        terminal.end();
        active = false;
      }
    },
    beginScreen: () => {
      if (!active) {
        active = terminal.begin();
      }

      return active;
    },
  };
  try {
    const tui = createTui(loadSnapshot());
    let frame = drawFrame(terminal, tui, runtime.color);
    for (;;) {
      const outcome = readOutcome(terminal, tui, frame);
      const step = applyOutcome(outcome, tui, frame, runtime);
      if (step.kind === 'exit') {
        return step.status;
      }

      frame = step.frame;
    }
  } finally {
    runtime.endScreen();
  }
}

/**
 * Reads one terminal key or mouse click and feeds it into the TUI controller.
 */
function readOutcome(terminal: WizardTty, tui: TuiController, frame: TuiFrame): TuiOutcome {
  const key = terminal.readKey(tui.isTextInput());
  if (key === KEY_CLICK) {
    return tui.handleClick(frame.targetAt(terminal.clickColumn(), terminal.clickRow()));
  }

  return tui.handleKey(key);
}

/**
 * Applies one controller outcome, returning either the next rendered frame or a process exit code.
 */
function applyOutcome(
  outcome: TuiOutcome,
  tui: TuiController,
  frame: TuiFrame,
  runtime: LoopRuntime,
): StepResult {
  if (outcome === 'unchanged') {
    return { kind: 'continue', frame };
  }

  if (outcome === 'redraw') {
    return { kind: 'continue', frame: drawFrame(runtime.terminal, tui, runtime.color) };
  }

  if (outcome === 'quit') {
    return { kind: 'exit', status: 0 };
  }

  if (outcome.kind === 'refresh') {
    const refreshed = runtime.loadSnapshot({
      probeSessions: outcome.probeSessions ?? false,
      probeRenewals: outcome.probeRenewals ?? false,
    });
    tui.updateSnapshot(refreshed, { kind: 'info', message: 'Refreshed environment state.' });
    return { kind: 'continue', frame: drawFrame(runtime.terminal, tui, runtime.color) };
  }

  if (outcome.kind === 'attach') {
    return executeAttach(outcome, tui, runtime);
  }

  return executeSuspended(outcome, tui, runtime);
}

/**
 * Verifies the target workspace, restores the main screen, and hands off to an attach command.
 */
function executeAttach(
  outcome: Extract<TuiOutcome, { kind: 'attach' }>,
  tui: TuiController,
  runtime: LoopRuntime,
): StepResult {
  if (outcome.expectedTarget !== undefined) {
    try {
      runtime.verifyTarget(outcome.expectedTarget);
    } catch (error) {
      tui.setNotice({ kind: 'error', message: formatError(error) });
      return { kind: 'continue', frame: drawFrame(runtime.terminal, tui, runtime.color) };
    }
  }

  runtime.endScreen();
  runtime.terminal.write(escapeOutput(outcome.command) + '\n');
  return { kind: 'exit', status: runtime.dispatch(outcome.args, outcome.boxConstraint) };
}

/**
 * Suspends the alternate screen, runs one CLI command, and re-enters the TUI with fresh state.
 */
function executeSuspended(
  action: Extract<TuiOutcome, { kind: 'run' }>,
  tui: TuiController,
  runtime: LoopRuntime,
): StepResult {
  runtime.endScreen();
  const notice = runSuspended(action, runtime);
  if (!runtime.beginScreen()) {
    if (notice.kind === 'error' && !action.pauseAfter) {
      safeWrite(runtime.terminal, `\nabx: ${escapeOutput(notice.message)}\n`);
    }

    safeWrite(runtime.terminal, 'abx: Could not restore the TUI terminal.\n');
    return { kind: 'exit', status: 1 };
  }

  const currentView = tui.view();
  const refreshed = runtime.loadSnapshot({
    probeSessions: needsSessionProbe(currentView),
    probeRenewals: needsRenewalProbe(currentView),
  });
  tui.updateSnapshot(refreshed, notice);
  return { kind: 'continue', frame: drawFrame(runtime.terminal, tui, runtime.color) };
}

/**
 * Renders the current view into the alternate screen and returns its click hit-tester.
 */
function drawFrame(terminal: WizardTty, tui: TuiController, color: boolean): TuiFrame {
  const frame = renderTui(tui.view(), terminal.columns(), terminal.rows(), color);
  terminal.write(frame.text);
  return frame;
}

/**
 * Runs a CLI command while the alternate screen is suspended, preserving process cwd across `-C`
 * dispatches and returning a status notice for the refreshed TUI.
 */
function runSuspended(
  action: Extract<TuiOutcome, { kind: 'run' }>,
  runtime: LoopRuntime,
): TuiNotice {
  const originalCwd = process.cwd();
  if (action.pauseAfter) {
    runtime.terminal.write(`$ ${escapeOutput(action.command)}\n`);
  }

  let notice: TuiNotice;
  try {
    if (action.expectedTarget !== undefined) {
      runtime.verifyTarget(action.expectedTarget);
    }

    const status = runtime.dispatch(action.args, action.boxConstraint);
    notice =
      status === 0
        ? { kind: 'info', message: `${action.summary} succeeded.` }
        : { kind: 'error', message: `${action.command} exited with status ${status}.` };
  } catch (error) {
    failActivity();
    const message = formatError(error);
    if (action.pauseAfter) {
      runtime.terminal.write(`abx: ${escapeOutput(message)}\n`);
    }

    notice = { kind: 'error', message };
  } finally {
    endActivity(undefined, { ifShown: true });
    restoreCwd(originalCwd);
  }

  if (action.pauseAfter) {
    runtime.terminal.write(PAUSE_PROMPT);
    runtime.pause();
  }

  return notice;
}

/**
 * Restores the working directory after a suspended `-C` command completes.
 */
function restoreCwd(directory: string): void {
  try {
    process.chdir(directory);
  } catch {
    // Keep running even if the original directory was removed externally.
  }
}

/**
 * Writes a final diagnostic line to the terminal without throwing if the terminal is already gone.
 */
function safeWrite(terminal: WizardTty, text: string): void {
  try {
    terminal.write(text);
  } catch {
    // Ignore secondary write failures while unwinding a lost terminal.
  }
}

/**
 * Reads a single byte from standard input.
 */
function readStdinByte(buffer: Buffer): number {
  return readSync(STDIN_FD, buffer, 0, 1, null);
}

/**
 * Reports whether an input error is transient and should be retried while waiting for Enter.
 */
function isRetryableReadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return error.code === 'EINTR' || error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK';
}

/**
 * Blocks on cooked stdin until Enter (or EOF) so the user can read command output before returning.
 */
export function waitForEnter(readByte: (buffer: Buffer) => number = readStdinByte): void {
  const byte = Buffer.alloc(1);
  for (;;) {
    let read: number;
    try {
      read = readByte(byte);
    } catch (error) {
      if (isRetryableReadError(error)) {
        continue;
      }

      return;
    }

    if (read <= 0 || byte[0] === RETURN_BYTE || byte[0] === CARRIAGE_RETURN_BYTE) {
      return;
    }
  }
}
