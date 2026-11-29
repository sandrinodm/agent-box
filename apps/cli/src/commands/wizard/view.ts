import type { WizardView } from './types.ts';

import { paint as rendition, theme } from '../../output/style.ts';

/**
 * Maximum content width in columns so lines remain scannable on wide terminals.
 */
const MAX_WIDTH = 84;

/**
 * Minimum terminal width in columns that receives the full three-column horizontal inset.
 */
const WIDE_VIEWPORT = 48;

/**
 * Minimum terminal height in rows that enables blank spacer rows and selected-item details.
 */
const ROOMY_HEIGHT = 16;

/**
 * Minimum terminal height in rows required to display the breadcrumb header line.
 */
const MIN_BREADCRUMB_HEIGHT = 7;

/**
 * Minimum terminal height in rows required to display the page title and key guide footer.
 */
const MIN_GUIDE_HEIGHT = 3;

/**
 * ANSI Control Sequence Introducer prefix for cursor positioning and line clearing.
 */
const CSI = '\u001b[';

/**
 * Minimum terminal width in columns that receives a one-column horizontal inset.
 */
const MIN_INSET_COLUMNS = 12;

/**
 * Minimum content width in columns before input and command prefixes (`├─ `, `$ `) are omitted.
 */
const MIN_PREFIX_WIDTH = 5;

/**
 * Minimum content width in columns that fits the full resize prompt on preview pages.
 */
const FULL_RESIZE_HINT_WIDTH = 31;

/**
 * Minimum content width in columns that includes mouse/wheel hints in the key guide.
 */
const POINTER_GUIDE_WIDTH = 62;

/**
 * ANSI SGR parameter for bold titles, commands, and key names.
 */
const SGR_BOLD = '1';

/**
 * ANSI SGR parameter for dimmed descriptions, rails, counts, and key actions.
 */
const SGR_DIM = '2';

/**
 * ANSI SGR yellow parameter for validation errors, resize warnings, and unselected badges.
 */
const SGR_WARNING = '33';

/**
 * Short warning shown when a preview command does not fit in the terminal viewport.
 */
const RESIZE_TO_RUN = 'Resize to run';

/**
 * The space between a row label and its badge.
 */
const BADGE_GAP = '  ';

/**
 * Rendered terminal frame with hit-testing for mouse clicks on picker rows.
 */
type WizardFrame = {
  /**
   * Full ANSI escape sequence string that redraws the viewport from home (`CSI H`).
   */
  text: string;

  /**
   * Whether the full preview command fits in the viewport so the run button can be activated.
   */
  canRun: boolean;

  /**
   * Maps a 1-based terminal column and row to the visible picker option index, or undefined.
   */
  optionAt: (column: number, row: number) => number | undefined;
};

/**
 * Styles a string with an ANSI SGR parameter when color output is enabled.
 */
type Paint = (text: string, style: string) => string;

/**
 * A wizard screen that presents selectable rows rather than a free-form text input.
 */
type Picker = Extract<WizardView, { kind: 'menu' | 'preview' }>;

/**
 * Shared terminal dimensions and colorizer passed to section renderers.
 */
type FrameLayout = {
  /**
   * Usable content width in columns after subtracting left and right margins.
   */
  width: number;

  /**
   * Left margin width in columns.
   */
  inset: number;

  /**
   * Whether the viewport is tall enough for extra blank spacers and row details.
   */
  roomy: boolean;

  /**
   * Colorizer bound to the frame's color setting.
   */
  paint: Paint;
};

/**
 * Terminal size in character cells that a frame is laid out for.
 */
export type Viewport = {
  /**
   * Width in columns.
   */
  readonly columns: number;

  /**
   * Height in rows.
   */
  readonly rows: number;
};

/**
 * Default hit-tester used on pages without selectable picker rows.
 */
const noOption: WizardFrame['optionAt'] = () => undefined;

/**
 * Draw one synchronized layout, keeping the active control in the visible viewport.
 */
export function renderWizard(
  view: WizardView,
  { columns, rows }: Viewport,
  color: boolean,
  warning?: string,
): WizardFrame {
  const inset = columns >= WIDE_VIEWPORT ? 3 : Number(columns >= MIN_INSET_COLUMNS);
  const width = Math.max(1, Math.min(MAX_WIDTH, columns - inset * 2 - 1));
  const height = Math.max(1, rows);
  const roomy = height >= ROOMY_HEIGHT;
  /**
   * Applies an SGR rendition using the frame's color capability.
   */
  const paint: Paint = (text, style) => rendition(text, style, color);
  const layout: FrameLayout = { width, inset, roomy, paint };
  const lines = heading(view, width, height, paint);
  const showFooter = height >= MIN_GUIDE_HEIGHT;
  const footerRows = Number(showFooter) + Number(roomy);
  const command = view.kind === 'preview' ? commandLines(view.command, width, paint) : [];
  const minControls = view.kind === 'input' ? 1 : Math.min(3, view.items.length);
  const optionalSpace = height - lines.length - footerRows - minControls - command.length;
  const hasInputError = view.kind === 'input' && Boolean(view.error);
  if (optionalSpace > 0 && !hasInputError) {
    lines.push(...guidance(view, warning, optionalSpace, layout));
  }

  if (roomy && lines.length + command.length + minControls + footerRows < height) {
    lines.push('');
  }

  const controlSpace = height - lines.length - footerRows;
  const canRun = command.length < controlSpace;
  const optionAt = appendControls(
    lines,
    view,
    { command, controlSpace, lastRow: height - footerRows, canRun },
    layout,
  );
  appendDetail(lines, view, canRun, layout);

  if (roomy && lines.length + footerRows <= height) {
    lines.push('');
  }

  if (showFooter) {
    lines.push(keyGuide(view, width, paint));
  }

  const margin = ' '.repeat(inset);
  const text = CSI + 'H' + lines.map((line) => margin + line + CSI + 'K').join('\r\n') + CSI + 'J';
  return { text, canRun, optionAt };
}

/**
 * Appends either the name editor or the preview/menu option rows, returning the click hit-tester.
 */
function appendControls(
  lines: Array<string>,
  view: WizardView,
  space: { command: Array<string>; controlSpace: number; lastRow: number; canRun: boolean },
  layout: FrameLayout,
): WizardFrame['optionAt'] {
  if (view.kind === 'input') {
    lines.push(inputLine(view.value, view.cursor, layout.width, layout.paint));
    if (view.error && space.controlSpace > 1) {
      const error = wrap('! ' + view.error, layout.width).slice(0, space.controlSpace - 1);
      lines.push(...error.map((line) => layout.paint(line, SGR_WARNING)));
    }

    return noOption;
  }

  if (view.kind === 'preview') {
    appendPreview(lines, space.command, space.controlSpace, {
      choices: view.items.length,
      layout,
    });
  }

  return appendOptions(lines, view, { lastRow: space.lastRow, canRun: space.canRun }, layout);
}

/**
 * Appends the selected row's dimmed detail foot when the viewport has room for it.
 */
function appendDetail(
  lines: Array<string>,
  view: WizardView,
  canRun: boolean,
  layout: FrameLayout,
): void {
  if (!layout.roomy || view.kind === 'input') {
    return;
  }

  const detail = view.items[view.selected]?.detail;
  if (detail && (canRun || view.selected === 0)) {
    lines.push(layout.paint(clip(theme.foot + detail, layout.width), SGR_DIM));
  }
}

/**
 * The header, description and warning lines that fit, dropping the description first.
 */
function guidance(
  { header, description }: WizardView,
  warning: string | undefined,
  available: number,
  { width, paint }: FrameLayout,
): Array<string> {
  const alert = warning ? wrap('! ' + warning, width).slice(0, available) : [];
  const headerRoom = available - alert.length;
  const context = header && headerRoom > 0 ? wrap(header, width).slice(0, headerRoom) : [];
  const room = headerRoom - context.length;
  const about = description && room > 0 ? wrap(description, width).slice(0, room) : [];
  return [
    ...context,
    ...about.map((line) => paint(line, SGR_DIM)),
    ...alert.map((line) => paint(line, SGR_WARNING)),
  ];
}

/**
 * Builds the top chrome (spacers, breadcrumb, and bold page title) that fits in `height`.
 */
function heading(view: WizardView, width: number, height: number, paint: Paint): Array<string> {
  const lines: Array<string> = [];
  if (height >= ROOMY_HEIGHT) {
    lines.push('');
  }

  if (height >= MIN_BREADCRUMB_HEIGHT) {
    lines.push(breadcrumb(view, width, paint));
  }

  if (height >= ROOMY_HEIGHT) {
    lines.push('');
  }

  if (height >= MIN_GUIDE_HEIGHT) {
    lines.push(paint(clip(view.title, width), SGR_BOLD));
  }

  return lines;
}

/**
 * Renders the `[abx]` badge, truncated navigation trail, and right-aligned item position counter.
 */
function breadcrumb(view: WizardView, width: number, paint: Paint): string {
  const path = ['Wizard', ...view.trail].join(' · ');
  const count = view.kind === 'input' ? '' : view.selected + 1 + ' / ' + view.items.length;
  const gap = '  ';
  const space = width - theme.badge.length - gap.length - (count ? count.length + gap.length : 0);
  if (space < 'Wizard'.length) {
    return paint(clip(theme.badge, width), theme.accent);
  }

  const crumbs = path.length <= space ? path : '…' + path.slice(-(space - 1));
  const header = paint(theme.badge, theme.accent) + gap + crumbs;
  if (!count) {
    return header;
  }

  const padding = width - theme.badge.length - gap.length - crumbs.length - count.length;
  return header + ' '.repeat(padding) + paint(count, SGR_DIM);
}

/**
 * Appends the wrapped preview command lines, or a resize warning when the command overflows.
 */
function appendPreview(
  lines: Array<string>,
  command: Array<string>,
  available: number,
  { choices, layout }: { choices: number; layout: FrameLayout },
): void {
  const { width, roomy, paint } = layout;
  const initialLength = lines.length;
  if (command.length < available) {
    lines.push(...command);
  } else {
    const hint =
      width >= FULL_RESIZE_HINT_WIDTH ? 'Resize to show the full command' : RESIZE_TO_RUN;
    if (available > 1) {
      lines.push(paint(clip(hint, width), SGR_WARNING));
    } else if (lines.length) {
      lines[lines.length - 1] = paint(clip(hint, width), SGR_WARNING);
    }
  }

  if (roomy && command.length && available - (lines.length - initialLength) > choices) {
    lines.push('');
  }
}

/**
 * Appends the visible window of picker rows centered around the selection and returns its
 * hit-tester.
 */
function appendOptions(
  lines: Array<string>,
  view: Picker,
  { lastRow, canRun }: { lastRow: number; canRun: boolean },
  layout: FrameLayout,
): WizardFrame['optionAt'] {
  const top = lines.length + 1;
  const available = lastRow - lines.length;
  const count = Math.min(view.items.length, Math.max(1, available));
  const first = Math.max(
    0,
    Math.min(view.selected - Math.floor(count / 2), view.items.length - count),
  );
  lines.push(...options(view, { start: first, count, canRun }, layout));
  return (col, row) => {
    if (
      col <= layout.inset ||
      col > layout.inset + layout.width ||
      row < top ||
      row >= top + count
    ) {
      return undefined;
    }

    return first + row - top;
  };
}

/**
 * Formats one visible slice of picker rows, highlighting the active row and replacing the run label
 * with a resize hint when the preview command does not fit.
 */
function options(
  view: Picker,
  { start, count, canRun }: { start: number; count: number; canRun: boolean },
  { width, paint }: FrameLayout,
): Array<string> {
  return view.items.slice(start, start + count).map((item, offset) => {
    const index = start + offset;
    const resize = !canRun && view.kind === 'preview' && index === 1;
    const label = resize ? RESIZE_TO_RUN : item.label;
    const badge = resize ? undefined : item.badge;
    if (index === view.selected) {
      const row = { label: theme.branch + label, badge, width };
      return labelled(row, theme.accent, SGR_DIM, paint);
    }

    const rail = paint(clip(theme.rail, width), SGR_DIM);
    const row = { label, badge, width: width - theme.rail.length };
    return rail + labelled(row, '', SGR_WARNING, paint);
  });
}

/**
 * A row label followed by its badge in another style, clipped together to the width.
 */
function labelled(
  { label, badge, width }: { label: string; badge: string | undefined; width: number },
  style: string,
  badgeStyle: string,
  paint: Paint,
): string {
  /**
   * Paints the label text unless the row has no style of its own.
   */
  const styled = (text: string) => (style ? paint(text, style) : text);
  const suffix = badge ? BADGE_GAP + badge : '';
  if (label.length + suffix.length <= width) {
    return styled(label) + (suffix ? paint(suffix, badgeStyle) : '');
  }

  return styled(clip(label + suffix, width));
}

/**
 * Renders the horizontally scrolled box-name input line with an accent bar cursor.
 */
function inputLine(value: string, cursor: number, width: number, paint: Paint): string {
  const prefix = width >= MIN_PREFIX_WIDTH ? theme.branch : '';
  const space = width - prefix.length;
  const start = Math.max(0, cursor - space + 1);
  const before = value.slice(start, cursor);
  const after = value.slice(cursor, cursor + space - before.length - 1);
  return paint(prefix, theme.accent) + before + paint('▏', theme.accent) + after;
}

/**
 * Wraps the previewed shell command with a leading `$ ` prompt on the first line.
 */
function commandLines(command: string, width: number, paint: Paint): Array<string> {
  const prefix = width >= MIN_PREFIX_WIDTH ? '$ ' : '';
  return wrap(command, width - prefix.length).map((line, index) => {
    const indent = index === 0 ? prefix : ' '.repeat(prefix.length);
    return paint(indent, SGR_DIM) + paint(line, SGR_BOLD);
  });
}

/**
 * Renders the bottom keybinding bar, collapsing to key names alone when the terminal is narrow.
 */
function keyGuide(view: WizardView, width: number, paint: Paint): string {
  const input = view.kind === 'input';
  const pointer = width >= POINTER_GUIDE_WIDTH;
  const movement = pointer ? '↑↓/wheel' : '↑↓';
  const choose = pointer && view.kind === 'menu' ? 'Enter/click' : 'Enter';
  const action = view.kind === 'preview' ? 'confirm' : 'select';
  const keys: Array<[string, string]> = input
    ? [
        ['←→', 'edit'],
        ['Enter', 'continue'],
      ]
    : [
        [movement, 'move'],
        [choose, action],
      ];
  if (view.trail.length) {
    keys.push(['Esc', 'back']);
  }

  keys.push([input ? 'Ctrl-C' : 'q', 'quit']);
  const compact = keys.map(([key, label]) => key + ' ' + label).join('  ');
  if (compact.length > width) {
    const short = keys.map(([key]) => key).join('  ');
    return paint(clip(short, width), SGR_BOLD);
  }

  return keys.map(([key, label]) => paint(key, SGR_BOLD) + paint(' ' + label, SGR_DIM)).join('  ');
}

/**
 * Truncates `text` to at most `width` characters, appending an ellipsis when clipped.
 */
function clip(text: string, width: number): string {
  if (width < 1) {
    return '';
  }

  return text.length <= width ? text : text.slice(0, width - 1) + '…';
}

/**
 * Word-wraps `text` to lines of at most `width` characters, splitting long tokens at `width`.
 */
function wrap(text: string, width: number): Array<string> {
  const lines: Array<string> = [];
  let remaining = text;
  while (remaining.length > width) {
    const space = remaining.lastIndexOf(' ', width);
    const end = space > 0 ? space : width;
    lines.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }

  lines.push(remaining);
  return lines;
}
