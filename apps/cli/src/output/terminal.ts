import { isatty } from 'node:tty';

import { activityOpen, endActivity, reportLine } from './progress.ts';
import { paint, theme, usesColor } from './style.ts';

/**
 * POSIX file descriptor for standard output, used for TTY and color detection.
 */
const STDOUT = 1;

/**
 * POSIX file descriptor for standard error, used for TTY and color detection.
 */
const STDERR = 2;

/**
 * Format the first line of a human-readable report.
 */
export const terminalPage = (title: string): string => {
  return accent(theme.badge) + '  ' + section(title);
};

/**
 * Emphasize a section heading without adding extra lines.
 */
export const section = (label: string): string => {
  return paint(label, '1', usesColor(STDOUT));
};

/**
 * Style supporting information on stdout.
 */
export const detail = (text: string): string => {
  return paint(text, '2', usesColor(STDOUT));
};

/**
 * Mark a focused item or the product name with the terminal's accent color.
 */
export const accent = (text: string): string => {
  return paint(text, theme.accent, usesColor(STDOUT));
};

/**
 * Close a group with its result or next action.
 */
export const foot = (text: string): string => {
  return detail(theme.foot) + text;
};

/**
 * Print a compact result on a terminal or just its value when redirected. When a step report is
 * open on stderr, the result closes that report instead of starting a second header.
 */
export const printResult = (title: string, value: string): void => {
  if (activityOpen()) {
    endActivity(isatty(STDOUT) ? value : paint(title, '1', usesColor(STDERR)));
    if (!isatty(STDOUT)) {
      console.log(value);
    }

    return;
  }

  console.log(isatty(STDOUT) ? terminalPage(title) + '\n' + foot(value) : value);
};

/**
 * Frame a host diagnostic on interactive stderr, preserving its original text in logs.
 */
export const diagnostic = (title: string, message: string, plain = message): string => {
  if (!isatty(STDERR)) {
    return plain;
  }

  const color = usesColor(STDERR);
  return (
    paint(theme.badge, theme.accent, color) +
    '  ' +
    paint(title, '1', color) +
    '\n' +
    paint(theme.foot, '2', color) +
    message
  );
};

/**
 * Emit a host-side notice independently of guest stdout.
 */
export const notice = (message: string): void => {
  if (reportLine(message)) {
    return;
  }

  const prefix = isatty(STDERR) ? paint(theme.badge, theme.accent, usesColor(STDERR)) + '  ' : '';
  console.error(prefix + message);
};
