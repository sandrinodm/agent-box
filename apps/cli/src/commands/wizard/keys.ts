import type { Input, Update } from './types.ts';

import {
  KEY_DELETE,
  KEY_DOWN,
  KEY_END,
  KEY_EOF,
  KEY_HOME,
  KEY_LEFT,
  KEY_PAGE_DOWN,
  KEY_PAGE_UP,
  KEY_RIGHT,
  KEY_UP,
  KEY_WHEEL_DOWN,
  KEY_WHEEL_UP,
} from './tty.ts';

/**
 * ASCII ETX (Ctrl-C) key code that cancels the wizard from any screen.
 */
const CTRL_C = 3;

/**
 * ASCII EOT (Ctrl-D) key code that cancels the wizard from any screen.
 */
const CTRL_D = 4;

/**
 * ASCII BS (Ctrl-H) key code for deleting the character before the cursor.
 */
const BACKSPACE = 8;

/**
 * ASCII LF key code accepted as Enter on terminals that send newline.
 */
const LINE_FEED = 10;

/**
 * ASCII CR key code for confirming a selection or submitting a name.
 */
const ENTER = 13;

/**
 * ASCII ESC key code for navigating back to the previous wizard page.
 */
export const ESCAPE = 27;

/**
 * Lowest printable ASCII code accepted by the box-name editor.
 */
const ASCII_SPACE = 32;

/**
 * Highest printable ASCII code accepted by the box-name editor.
 */
const ASCII_TILDE = 126;

/**
 * ASCII DEL key code sent by most terminals for the Backspace key.
 */
const ASCII_DEL = 127;

/**
 * Maximum draft length accepted before appending an invalid overflow marker.
 */
const MAX_DRAFT_LENGTH = 256;

/**
 * Invalid character appended at `MAX_DRAFT_LENGTH` so overlong drafts fail validation.
 */
const EXTRA_INPUT_MARKER = '?';

/**
 * ASCII codes for `Q` and `q`, which cancel the wizard outside text inputs.
 */
export const QUIT_KEYS = new Set([0x51, 0x71]);

/**
 * ASCII code for `k`, moving menu selection up one row.
 */
const MOVE_UP = 0x6b;

/**
 * ASCII code for `j`, moving menu selection down one row.
 */
const MOVE_DOWN = 0x6a;

/**
 * Key codes that immediately cancel the wizard regardless of the active page.
 */
export const EXIT_KEYS = new Set([CTRL_C, CTRL_D, KEY_EOF]);

/**
 * Key codes treated as confirmation on menus, previews, and name inputs.
 */
export const ENTER_KEYS = new Set([ENTER, LINE_FEED]);

/**
 * Computes the next highlighted row index clamped to `[0, last]` for navigation keys, returning
 * `selected` unchanged for any unrecognized key.
 */
export function nextSelection(key: number, selected: number, last: number): number {
  switch (key) {
    case KEY_UP:
    case KEY_WHEEL_UP:
    case MOVE_UP:
      return Math.max(0, selected - 1);
    case KEY_DOWN:
    case KEY_WHEEL_DOWN:
    case MOVE_DOWN:
      return Math.min(last, selected + 1);
    case KEY_HOME:
    case KEY_PAGE_UP:
      return 0;
    case KEY_END:
    case KEY_PAGE_DOWN:
      return last;
    default:
      return selected;
  }
}

/**
 * Applies a cursor movement, deletion, or printable-character key to the box-name input page.
 */
export function editName(page: Input, key: number): Update {
  switch (key) {
    case KEY_LEFT:
      return moveCursor(page, Math.max(0, page.cursor - 1));
    case KEY_RIGHT:
      return moveCursor(page, Math.min(page.value.length, page.cursor + 1));
    case KEY_HOME:
      return moveCursor(page, 0);
    case KEY_END:
      return moveCursor(page, page.value.length);
    case BACKSPACE:
    case ASCII_DEL:
      return removeCharacter(page, page.cursor - 1);
    case KEY_DELETE:
      return removeCharacter(page, page.cursor);
    default:
      return insertCharacter(page, key);
  }
}

/**
 * Moves the input cursor to `cursor` in place, returning `'unchanged'` when it is already there.
 */
function moveCursor(page: Input, cursor: number): Update {
  if (page.cursor === cursor) {
    return 'unchanged';
  }

  page.cursor = cursor;
  return 'redraw';
}

/**
 * Deletes the character at `offset` from the draft name and places the cursor at `offset`, ignoring
 * out-of-range offsets.
 */
function removeCharacter(page: Input, offset: number): Update {
  if (offset < 0 || offset >= page.value.length) {
    return 'unchanged';
  }

  const value = page.value.slice(0, offset) + page.value.slice(offset + 1);
  return updateName(page, value, offset);
}

/**
 * Inserts a printable ASCII character at the cursor, substituting `EXTRA_INPUT_MARKER` at
 * `MAX_DRAFT_LENGTH` so overlong drafts fail validation and ignoring further input beyond that
 * cap.
 */
function insertCharacter(page: Input, key: number): Update {
  if (key < ASCII_SPACE || key > ASCII_TILDE || page.value.length > MAX_DRAFT_LENGTH) {
    return 'unchanged';
  }

  const { value, cursor } = page;
  // Keep overflow invalid even when the truncated draft would pass validation after trimming.
  const character =
    value.length === MAX_DRAFT_LENGTH ? EXTRA_INPUT_MARKER : String.fromCharCode(key);
  const updated = value.slice(0, cursor) + character + value.slice(cursor);
  return updateName(page, updated, cursor + 1);
}

/**
 * Mutates the input page with the new draft text and cursor position, clearing any prior validation
 * error so the screen redraws.
 */
function updateName(page: Input, value: string, cursor: number): Update {
  page.value = value;
  page.cursor = cursor;
  delete page.error;
  return 'redraw';
}
