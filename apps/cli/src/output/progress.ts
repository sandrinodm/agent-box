import { isatty } from 'node:tty';

import { recordDiagnostic } from './diagnostics.ts';
import { paint, theme, usesColor } from './style.ts';

/**
 * POSIX file descriptor for standard error, queried by the default progress output.
 */
const STDERR = 2;

/**
 * ANSI SGR parameter for bold text in activity headers.
 */
const SGR_BOLD = '1';

/**
 * ANSI SGR parameter for dimmed tree guides, subjects, and elapsed durations.
 */
const SGR_DIM = '2';

/**
 * ANSI SGR green parameter for completed step markers.
 */
const SGR_DONE = '32';

/**
 * ANSI SGR red parameter for failed step markers and failure reasons.
 */
const SGR_FAILED = '31';

/**
 * Symbol printed before a completed step label.
 */
const DONE_MARK = '✓';

/**
 * Symbol printed before a failed step label or standalone failure reason.
 */
const FAILED_MARK = '✗';

/**
 * Milliseconds in one second, used to convert elapsed step durations.
 */
const MS_PER_SECOND = 1000;

/**
 * Seconds in one minute, used to split long durations into minutes and seconds.
 */
const SECONDS_PER_MINUTE = 60;

/**
 * Threshold in milliseconds below which durations include one decimal place.
 */
const SHOW_TENTHS_BELOW_MS = 10_000;

/**
 * Threshold in milliseconds below which step durations are omitted as noise.
 */
const HIDE_DURATION_BELOW_MS = 100;

/**
 * Starts each step line on a non-interactive stderr.
 */
const PLAIN_PREFIX = 'abx: ';

/**
 * Animates one status line on stderr from a native thread, so it keeps moving while the CLI blocks
 * in synchronous child processes.
 */
export type Ticker = {
  /**
   * Shows `lead`, a spinner frame and `label`, and restarts the elapsed time.
   */
  readonly start: (lead: string, label: string, color: boolean) => void;

  /**
   * Writes `text` above the spinner line, or directly when no spinner is shown.
   */
  readonly print: (text: string) => void;

  /**
   * Removes the spinner line.
   */
  readonly stop: () => void;
};

/**
 * State of the currently animating step within an active report.
 */
type OpenStep = {
  /**
   * Text describing the work currently in progress.
   */
  readonly label: string;

  /**
   * Epoch timestamp in milliseconds (`Date.now()`) when the step started.
   */
  readonly since: number;

  /**
   * When true, the step disappears on completion instead of leaving a permanent line.
   */
  readonly transient: boolean;
};

/**
 * Mutable state for the single interactive progress report open on stderr.
 */
type Report = {
  /**
   * Currently animating step, or undefined when idle between steps.
   */
  open: OpenStep | undefined;

  /**
   * Formatted header waiting for the first lasting output, or undefined once emitted.
   */
  header: string | undefined;
};

/**
 * Where a report goes: the optional native animation, whether stderr is an interactive terminal,
 * whether it takes color, and how a finished line is written.
 */
export type ProgressOutput = {
  /**
   * Optional native spinner thread used to animate the active step on stderr.
   */
  readonly ticker: Ticker | undefined;

  /**
   * Returns whether stderr is attached to an interactive terminal.
   */
  readonly interactive: () => boolean;

  /**
   * Returns whether stderr accepts ANSI color escape sequences.
   */
  readonly color: () => boolean;

  /**
   * Writes one completed line to stderr when no spinner is active.
   */
  readonly write: (line: string) => void;
};

/**
 * Default progress destination targeting process stderr without a native ticker.
 */
const STDERR_OUTPUT: ProgressOutput = {
  /**
   * No native spinner installed until `installTicker` supplies one.
   */
  ticker: undefined,

  /**
   * Checks whether process stderr is attached to a TTY.
   */
  interactive: () => isatty(STDERR),

  /**
   * Checks whether process stderr supports ANSI color output.
   */
  color: () => usesColor(STDERR),

  /**
   * Emits a completed line to stderr via `console.error`.
   */
  write: (line) => {
    console.error(line);
  },
};

let output = STDERR_OUTPUT;
let report: Report | undefined;
// Set by beginActivity on a non-interactive stderr, where each lasting step prints one plain line.
let plain = false;

/**
 * Selects the native animation for stderr. Without one, steps still print when they finish.
 */
export const installTicker = (ticker: Ticker | undefined): void => {
  output = { ...STDERR_OUTPUT, ticker };
};

/**
 * Replaces the report destination and discards any open report. For tests.
 */
export const redirectProgress = (destination: Partial<ProgressOutput> = {}): void => {
  output = { ...STDERR_OUTPUT, ...destination };
  report = undefined;
  plain = false;
};

/**
 * Opens a step report on an interactive stderr. Its `[abx] Title subject` header appears with the
 * first lasting line, so work made only of transient steps leaves nothing behind. Nested reports
 * join the one already open, so a command can call another without a second header. On a
 * non-interactive stderr no report opens; each lasting step prints one `abx: <step>` line instead.
 */
export const beginActivity = (title: string, subject?: string): void => {
  if (report !== undefined) {
    return;
  }

  if (!output.interactive()) {
    plain = true;
    return;
  }

  const color = output.color();
  const about = subject ? paint('  ' + subject, SGR_DIM, color) : '';
  const header = paint(theme.badge, theme.accent, color) + '  ' + paint(title, SGR_BOLD, color);
  report = { open: undefined, header: header + about };
};

/**
 * Finishes the open step and animates the next one. A transient step disappears when it finishes,
 * which suits waits that are usually instant, such as a lock.
 */
export const step = (label: string, options: { transient?: boolean } = {}): void => {
  recordDiagnostic({ event: 'step', label });
  if (report === undefined) {
    // Without a terminal, long work such as an image build is not silent: one line per step.
    if (plain && options.transient !== true) {
      output.write(PLAIN_PREFIX + label);
    }

    return;
  }

  closeStep(report, 'done');
  const transient = options.transient ?? false;
  if (!transient) {
    showHeader(report);
  }

  report.open = { label, since: Date.now(), transient };
  const color = output.color();
  output.ticker?.start(paint(theme.branch, SGR_DIM, color), label, color);
};

/**
 * Prints a permanent line inside the report, such as a warning, without breaking the animation.
 */
export const reportLine = (text: string): boolean => {
  if (report === undefined) {
    return false;
  }

  showHeader(report);
  emit(paint(theme.rail, SGR_DIM, output.color()) + text);
  return true;
};

/**
 * Finishes the open step and stops the animation, keeping the report open for more steps.
 */
export const settle = (): void => {
  if (report !== undefined) {
    closeStep(report, 'done');
  }
};

/**
 * Closes the report. `summary` becomes its `└─` line on stderr; without one, a report that showed
 * any lines still gets a plain foot so the tree is closed, and one that showed nothing stays
 * silent. With `ifShown`, the summary is dropped too when nothing was shown.
 */
export const endActivity = (summary?: string, options: { ifShown?: boolean } = {}): void => {
  plain = false;
  if (report === undefined) {
    return;
  }

  closeStep(report, 'done');
  const current = report;
  report = undefined;
  const shown = current.header === undefined;
  if (shown || (summary !== undefined && !options.ifShown)) {
    showHeader(current);
    emit(paint(theme.foot, SGR_DIM, output.color()) + (summary ?? 'Done'));
  }
};

/**
 * Marks the open step as failed, with an optional `reason` on the rail below it, and keeps the
 * report open for cleanup or the next item. With no step open, the reason becomes the failed line.
 * Returns false when no report is open, so the caller prints the error itself.
 */
export const failStep = (reason?: string): boolean => {
  recordDiagnostic({ event: 'step-failed' });
  if (report === undefined) {
    return false;
  }

  const color = output.color();
  if (report.open === undefined || report.open.transient) {
    closeStep(report, 'failed');
    if (reason !== undefined) {
      showHeader(report);
      emit(
        paint(theme.branch, SGR_DIM, color) + paint(FAILED_MARK, SGR_FAILED, color) + ' ' + reason,
      );
    }

    return true;
  }

  closeStep(report, 'failed');
  if (reason !== undefined) {
    emit(paint(theme.rail, SGR_DIM, color) + paint(reason, SGR_FAILED, color));
  }

  return true;
};

/**
 * Marks the open step as failed and closes the report so an error can be printed after it. An open
 * transient step, such as cleanup after an earlier failure, is dropped without a mark.
 */
export const failActivity = (): void => {
  plain = false;
  if (report === undefined) {
    return;
  }

  closeStep(report, 'failed');
  report = undefined;
};

/**
 * Whether a report is open on stderr.
 */
export const activityOpen = (): boolean => report !== undefined;

/**
 * Formats a step duration: hidden under 0.1s, tenths under 10s, then seconds and minutes.
 */
export const formatDuration = (ms: number): string => {
  if (ms < HIDE_DURATION_BELOW_MS) {
    return '';
  }

  if (ms < SHOW_TENTHS_BELOW_MS) {
    return (ms / MS_PER_SECOND).toFixed(1) + 's';
  }

  const seconds = Math.round(ms / MS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) {
    return seconds + 's';
  }

  const rest = seconds % SECONDS_PER_MINUTE;
  return Math.floor(seconds / SECONDS_PER_MINUTE) + 'm ' + String(rest).padStart(2, '0') + 's';
};

/**
 * Stops the active spinner and emits the finished step line unless the step was transient.
 */
const closeStep = (current: Report, outcome: 'done' | 'failed'): void => {
  const open = current.open;
  if (open === undefined) {
    return;
  }

  current.open = undefined;
  output.ticker?.stop();
  if (open.transient) {
    return;
  }

  showHeader(current);
  const color = output.color();
  const failed = outcome === 'failed';
  const mark = failed ? paint(FAILED_MARK, SGR_FAILED, color) : paint(DONE_MARK, SGR_DONE, color);
  const duration = formatDuration(Date.now() - open.since);
  const time = duration ? paint('  ' + duration, SGR_DIM, color) : '';
  emit(paint(theme.branch, SGR_DIM, color) + mark + ' ' + open.label + time);
};

/**
 * Emits the deferred report header once, immediately before the first lasting line or summary.
 */
const showHeader = (current: Report): void => {
  if (current.header !== undefined) {
    const header = current.header;
    current.header = undefined;
    emit(header);
  }
};

/**
 * Writes a whole stderr line, routing above the spinner while one is animating.
 */
const emit = (line: string): void => {
  if (output.ticker !== undefined && report?.open !== undefined) {
    output.ticker.print(line + '\n');
    return;
  }

  output.write(line);
};
