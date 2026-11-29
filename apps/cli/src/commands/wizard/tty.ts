/**
 * Up arrow.
 */
export const KEY_UP = 256;

/**
 * Down arrow.
 */
export const KEY_DOWN = 257;

/**
 * Left arrow.
 */
export const KEY_LEFT = 258;

/**
 * Right arrow.
 */
export const KEY_RIGHT = 259;

/**
 * Forward delete.
 */
export const KEY_DELETE = 260;

/**
 * Home.
 */
export const KEY_HOME = 261;

/**
 * End.
 */
export const KEY_END = 262;

/**
 * Page up.
 */
export const KEY_PAGE_UP = 263;

/**
 * Page down.
 */
export const KEY_PAGE_DOWN = 264;

/**
 * The terminal viewport changed since the last key.
 */
export const KEY_RESIZE = 265;

/**
 * The terminal is closed or input has ended.
 */
export const KEY_EOF = 266;

/**
 * Left mouse button press.
 */
export const KEY_CLICK = 267;

/**
 * One vertical wheel step up.
 */
export const KEY_WHEEL_UP = 268;

/**
 * One vertical wheel step down.
 */
export const KEY_WHEEL_DOWN = 269;

/**
 * Synchronous terminal access. Key results are input bytes or the codes above.
 */
export type WizardTty = {
  /**
   * Enters raw mode and the alternate screen buffer, returning whether setup succeeded.
   */
  begin: () => boolean;

  /**
   * Leaves the alternate screen buffer and restores original terminal settings.
   */
  end: () => void;

  /**
   * Blocks for the next decoded key code or mouse event, optionally interpreting text input.
   */
  readKey: (textMode: boolean) => number;

  /**
   * Returns the latest cached terminal width in columns.
   */
  columns: () => number;

  /**
   * Returns the latest cached terminal height in rows.
   */
  rows: () => number;

  /**
   * Returns the 1-based column of the most recent mouse click.
   */
  clickColumn: () => number;

  /**
   * Returns the 1-based row of the most recent mouse click.
   */
  clickRow: () => number;

  /**
   * Writes raw bytes or escape sequences directly to standard output.
   */
  write: (message: string) => void;

  /**
   * Blocks on cooked standard input until Enter or EOF after a suspended command completes.
   */
  waitForEnter?: (() => void) | undefined;
};
