import { isatty } from 'node:tty';

/**
 * Shared marks and ANSI rendition for the CLI and the interactive picker.
 */
export const theme = {
  /**
   * Product prefix shown at the start of CLI headers and interactive notices.
   */
  badge: '[abx]',

  /**
   * ANSI SGR bold yellow parameter used for the badge and focused controls.
   */
  accent: '1;33',

  /**
   * Box-drawing prefix for an active step or selected menu row.
   */
  branch: '├─ ',

  /**
   * Box-drawing continuation prefix for nested output lines and unselected rows.
   */
  rail: '│  ',

  /**
   * Box-drawing closing prefix for report summaries and trailing item details.
   */
  foot: '└─ ',
} as const;

/**
 * Respect the terminal's color preferences independently on each output stream.
 */
export const usesColor = (fd: number): boolean => {
  return isatty(fd) && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
};

/**
 * Apply an ANSI rendition only when the destination supports it.
 */
export const paint = (text: string, style: string, color: boolean): string => {
  return color ? '\u001b[' + style + 'm' + text + '\u001b[0m' : text;
};
