import { escapeOutput } from '@agent-box/smolvm';

import type { TuiClickTarget } from './model.types.ts';

import { theme } from '../../output/style.ts';

/**
 * Minimum terminal column count required for a two-column split layout.
 */
export const SPLIT_MIN_COLUMNS = 84;

/**
 * Fixed column width of the left list pane in wide split mode.
 */
export const LEFT_PANE_WIDTH = 34;

/**
 * Vertical divider drawn between left and right split panes.
 */
export const PANE_GAP = ' │ ';

/**
 * Short commit hash length shown in Git summaries.
 */
export const SHORT_HASH_LENGTH = 7;

/**
 * Backend machine state indicating a live running VM.
 */
export const RUNNING_STATE = 'running';

/**
 * ANSI SGR code for bold text.
 */
export const SGR_BOLD = '1';

/**
 * ANSI SGR code for dim secondary text.
 */
export const SGR_DIM = '2';

/**
 * ANSI SGR code for red error or destructive accents.
 */
export const SGR_RED = '31';

/**
 * ANSI SGR code for green running or healthy accents.
 */
export const SGR_GREEN = '32';

/**
 * ANSI SGR code for yellow warning accents.
 */
export const SGR_YELLOW = '33';

/**
 * ANSI SGR code for cyan repository and network accents.
 */
export const SGR_CYAN = '36';

/**
 * ANSI SGR code for active navigation tabs.
 */
export const SGR_ACTIVE_TAB = '1;33';

/**
 * Fixed column width reserved for key labels in key-value lines.
 */
const KV_LABEL_WIDTH = 11;

/**
 * Matches ANSI SGR escape sequences when measuring visible column width.
 */
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu;

/**
 * Inclusive Unicode code-point ranges that occupy zero terminal cells.
 */
const ZERO_WIDTH_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x03_00, 0x03_6f],
  [0x1a_b0, 0x1a_ff],
  [0x1d_c0, 0x1d_ff],
  [0x20_0b, 0x20_0d],
  [0x20_d0, 0x20_ff],
  [0xfe_00, 0xfe_0f],
  [0xfe_20, 0xfe_2f],
  [0xfe_ff, 0xfe_ff],
  [0xe_01_00, 0xe_01_ef],
];

/**
 * Inclusive Unicode code-point ranges that occupy two terminal cells.
 */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x11_00, 0x11_5f],
  [0x23_29, 0x23_2a],
  [0x2e_80, 0xa4_cf],
  [0xac_00, 0xd7_a3],
  [0xf9_00, 0xfa_ff],
  [0xfe_10, 0xfe_19],
  [0xfe_30, 0xfe_6f],
  [0xff_00, 0xff_60],
  [0xff_e0, 0xff_e6],
  [0x1_f3_00, 0x1_fa_ff],
  [0x2_00_00, 0x3_ff_fd],
];

/**
 * Function that optionally applies an ANSI SGR style code to text.
 */
export type Paint = (text: string, style: string) => string;

/**
 * Clickable bounding box on a single terminal row.
 */
export type HitRegion = {
  /**
   * 1-based terminal row.
   */
  row: number;

  /**
   * 1-based starting column (inclusive).
   */
  startCol: number;

  /**
   * 1-based ending column (inclusive).
   */
  endCol: number;

  /**
   * Semantic action triggered on click.
   */
  target: TuiClickTarget;
};

/**
 * Mutable layout context passed into every frame section renderer.
 */
export type RenderContext = {
  /**
   * Usable inner content width in columns.
   */
  width: number;

  /**
   * Total viewport height in rows.
   */
  height: number;

  /**
   * Left horizontal margin in spaces.
   */
  inset: number;

  /**
   * Color/monochrome painter.
   */
  paint: Paint;

  /**
   * Accumulated clickable regions for this frame.
   */
  hits: Array<HitRegion>;
};

/**
 * Geometry for rendering one section body or list block.
 */
export type SectionRegion = {
  /**
   * 1-based top terminal row of the block.
   */
  startRow: number;

  /**
   * Maximum number of rows available.
   */
  budget: number;
};

/**
 * Geometry for rendering a sub-tab strip or box detail panel.
 */
export type PanelRegion = {
  /**
   * Panel column width.
   */
  width: number;

  /**
   * 1-based top row.
   */
  startRow: number;

  /**
   * 1-based left column.
   */
  startCol: number;

  /**
   * Maximum rows available for this panel, when bounded.
   */
  budget?: number;
};

/**
 * Value and caret offset for a single-line editable modal field.
 */
export type InputFieldState = {
  /**
   * Current raw input string.
   */
  value: string;

  /**
   * UTF-16 caret offset within `value`.
   */
  cursor: number;
};

/**
 * Escapes control characters, ANSI escape sequences, and bidi overrides from external text.
 */
export function safeText(text: string): string {
  return escapeOutput(text);
}

/**
 * Returns the terminal cell width (`0`, `1`, or `2`) of a single Unicode code point.
 */
export function codePointCells(cp: number): number {
  if (inRanges(cp, ZERO_WIDTH_RANGES)) {
    return 0;
  }

  if (inRanges(cp, WIDE_RANGES)) {
    return 2;
  }

  return 1;
}

/**
 * Measures the display width of plain text in terminal cells without splitting surrogate pairs.
 */
export function cellWidth(text: string): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    total += cp === undefined ? 0 : codePointCells(cp);
  }

  return total;
}

/**
 * Measures the visible terminal cell width of a string that may contain ANSI SGR sequences.
 */
export function visibleCellWidth(ansiText: string): number {
  return cellWidth(ansiText.replaceAll(ANSI_ESCAPE, ''));
}

/**
 * Clips plain text to at most `width` terminal cells, appending an ellipsis when truncated.
 */
export function clip(text: string, width: number): string {
  if (width < 1) {
    return '';
  }

  if (cellWidth(text) <= width) {
    return text;
  }

  const limit = width - 1;
  if (limit === 0) {
    return '…';
  }

  return takePrefixCells(text, limit) + '…';
}

/**
 * Clips and right-pads plain text to an exact terminal cell width.
 */
export function padCells(text: string, width: number): string {
  const clipped = clip(text, width);
  const used = cellWidth(clipped);
  return used >= width ? clipped : clipped + ' '.repeat(width - used);
}

/**
 * Pads a possibly ANSI-styled string to a fixed visible terminal cell width.
 */
export function padVisible(text: string, width: number): string {
  const visible = visibleCellWidth(text);
  return visible >= width ? text : text + ' '.repeat(width - visible);
}

/**
 * Renders a clickable sub-tab bar and registers click hit-regions.
 */
export function renderSubTabBar(
  labels: ReadonlyArray<string>,
  activeIndex: number,
  panel: PanelRegion,
  ctx: RenderContext,
): string {
  const parts: Array<string> = [];
  let col = panel.startCol;
  for (let index = 0; index < labels.length; index++) {
    const label = labels[index];
    if (label === undefined) {
      continue;
    }

    const safeLabel = safeText(label);
    const active = index === activeIndex;
    const token = active ? `[${safeLabel}]` : ` ${safeLabel} `;
    const tokenWidth = cellWidth(token);
    if (col - panel.startCol + tokenWidth > panel.width) {
      break;
    }

    ctx.hits.push({
      row: panel.startRow,
      startCol: col,
      endCol: col + tokenWidth - 1,
      target: { kind: 'subtab', index },
    });
    parts.push(active ? ctx.paint(token, SGR_ACTIVE_TAB) : ctx.paint(token, SGR_DIM));
    col += tokenWidth + 1;
  }

  return parts.join(' ');
}

/**
 * Merges left and right column buffers into fixed-width split lines.
 */
export function mergeColumns(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
  layout: { leftWidth: number; budget: number },
  paint: Paint,
): Array<string> {
  const count = Math.min(layout.budget, Math.max(left.length, right.length));
  const divider = paint(PANE_GAP, SGR_DIM);
  const merged: Array<string> = [];
  for (let index = 0; index < count; index++) {
    const leftCell = padVisible(left[index] ?? '', layout.leftWidth);
    const rightCell = right[index] ?? '';
    merged.push(leftCell + divider + rightCell);
  }

  return merged;
}

/**
 * Formats a dim key label followed by its escaped, clipped value.
 */
export function kvLine(label: string, value: string, width: number, paint: Paint): string {
  if (width < 1) {
    return '';
  }

  const labelWidth = Math.min(KV_LABEL_WIDTH, width);
  const rest = width - labelWidth;
  if (rest <= 0) {
    return paint(clip(safeText(label), width), SGR_DIM);
  }

  const key = padCells(safeText(label), labelWidth);
  return paint(key, SGR_DIM) + clip(safeText(value), rest);
}

/**
 * Formats a dim key label followed by an ANSI-safe, cell-bounded inline input field.
 */
export function kvInputLine(
  label: string,
  input: InputFieldState,
  width: number,
  paint: Paint,
): string {
  if (width < 1) {
    return '';
  }

  const labelWidth = Math.min(KV_LABEL_WIDTH, Math.max(0, width - 1));
  const key = labelWidth > 0 ? paint(padCells(safeText(label), labelWidth), SGR_DIM) : '';
  const fieldWidth = Math.max(1, width - labelWidth);
  return key + renderInputField(input.value, input.cursor, fieldWidth, paint);
}

/**
 * Renders an escaped inline text field windowed around the caret so ANSI codes are never sliced.
 */
export function renderInputField(
  value: string,
  cursor: number,
  width: number,
  paint: Paint,
): string {
  const split = clampCursor(value, cursor);
  const before = safeText(value.slice(0, split));
  const after = safeText(value.slice(split));
  const caret = paint('▏', theme.accent);
  const textBudget = Math.max(0, width - 1);
  if (textBudget === 0) {
    return caret;
  }

  const beforeCells = cellWidth(before);
  const afterCells = cellWidth(after);
  if (beforeCells + afterCells <= textBudget) {
    return before + caret + after;
  }

  const afterReserve = Math.min(afterCells, Math.floor(textBudget / 3));
  const visBefore = takeSuffixCells(before, textBudget - afterReserve);
  const visAfter = takePrefixCells(after, textBudget - cellWidth(visBefore));
  return visBefore + caret + visAfter;
}

/**
 * Shortens a Git commit hash to its first 7 safe characters.
 */
export function shortHash(commit: string | null): string {
  return commit === null ? '-' : safeText(commit).slice(0, SHORT_HASH_LENGTH);
}

/**
 * Capitalizes the first character of a label.
 */
export function capitalize(word: string): string {
  const first = word[0];
  return first === undefined ? word : first.toUpperCase() + word.slice(1);
}

/**
 * Keeps the selected index centered within a scrollable viewport window.
 */
export function windowStart(selected: number, total: number, visible: number): number {
  if (visible <= 0 || total <= visible) {
    return 0;
  }

  return Math.max(0, Math.min(selected - Math.floor(visible / 2), total - visible));
}

/**
 * Options for rendering a scrollable list or table with clickable rows.
 */
export type ClickableListSpec<T> = {
  /**
   * Optional dim column header rendered above the rows.
   */
  header?: string;

  /**
   * Items to display in the list.
   */
  items: ReadonlyArray<T>;

  /**
   * Highlighted row index.
   */
  selectedIndex: number;

  /**
   * Row click width in columns.
   */
  width: number;

  /**
   * Formats one item into a clipped display line.
   */
  formatRow: (item: T, selected: boolean) => string;
};

/**
 * Renders an optional header and a bounded window of clickable list/table rows.
 */
export function renderClickableRows<T>(
  spec: ClickableListSpec<T>,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  const lines: Array<string> =
    spec.header !== undefined ? [ctx.paint(clip(spec.header, spec.width), SGR_DIM)] : [];
  const windowSize = region.budget - lines.length;
  if (windowSize <= 0) {
    return lines;
  }

  const first = windowStart(spec.selectedIndex, spec.items.length, windowSize);
  const count = Math.min(windowSize, spec.items.length - first);
  for (let offset = 0; offset < count; offset++) {
    const index = first + offset;
    const item = spec.items[index];
    if (item === undefined) {
      continue;
    }

    ctx.hits.push({
      row: region.startRow + lines.length,
      startCol: ctx.inset + 1,
      endCol: ctx.inset + spec.width,
      target: { kind: 'row', index },
    });
    lines.push(spec.formatRow(item, index === spec.selectedIndex));
  }

  return lines;
}

/**
 * Checks whether a code point falls inside any inclusive range pair.
 */
function inRanges(cp: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  return ranges.some(([start, end]) => cp >= start && cp <= end);
}

/**
 * Clamps a UTF-16 caret offset to `value` without splitting a UTF-16 surrogate pair.
 */
function clampCursor(value: string, cursor: number): number {
  let offset = Math.max(0, Math.min(cursor, value.length));
  if (offset > 0 && offset < value.length) {
    const prev = value.charCodeAt(offset - 1);
    const curr = value.charCodeAt(offset);
    if (prev >= 0xd8_00 && prev <= 0xdb_ff && curr >= 0xdc_00 && curr <= 0xdf_ff) {
      offset += 1;
    }
  }

  return offset;
}

/**
 * Takes the longest prefix of `text` fitting within `limit` terminal cells.
 */
function takePrefixCells(text: string, limit: number): string {
  if (limit <= 0) {
    return '';
  }

  const parts: Array<string> = [];
  let used = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }

    const cells = codePointCells(cp);
    if (cells === 0 && used === 0) {
      continue;
    }

    if (used + cells > limit) {
      break;
    }

    parts.push(ch);
    used += cells;
  }

  trimTrailingJoiners(parts);
  return parts.join('');
}

/**
 * Takes the longest suffix of `text` fitting within `limit` terminal cells.
 */
function takeSuffixCells(text: string, limit: number): string {
  if (limit <= 0) {
    return '';
  }

  const chars = Array.from(text);
  const kept: Array<string> = [];
  let used = 0;
  for (let index = chars.length - 1; index >= 0; index--) {
    const ch = chars[index];
    const cp = ch?.codePointAt(0);
    if (ch === undefined || cp === undefined) {
      continue;
    }

    const cells = codePointCells(cp);
    if (used + cells > limit) {
      break;
    }

    kept.push(ch);
    used += cells;
  }

  kept.reverse();
  trimLeadingZeroWidth(kept);
  return kept.join('');
}

/**
 * Removes trailing zero-width joiners that would dangle at a truncation boundary.
 */
function trimTrailingJoiners(parts: Array<string>): void {
  while (parts.length > 0) {
    const last = parts.at(-1);
    const cp = last?.codePointAt(0);
    if (cp === undefined || (cp !== 0xfe_ff && (cp < 0x20_0b || cp > 0x20_0d))) {
      break;
    }

    parts.pop();
  }
}

/**
 * Removes leading zero-width combining marks whose base character was scrolled out of view.
 */
function trimLeadingZeroWidth(parts: Array<string>): void {
  while (parts.length > 0) {
    const first = parts[0];
    const cp = first?.codePointAt(0);
    if (cp === undefined || codePointCells(cp) !== 0) {
      break;
    }

    parts.shift();
  }
}
