import type { TuiSessionEntry, TuiView } from './model.types.ts';
import type { TuiBox } from './tui.types.ts';
import type { Paint, PanelRegion, RenderContext, SectionRegion } from './view-helpers.ts';

import { theme } from '../../output/style.ts';
import { BOX_SUBTABS } from './model.ts';
import {
  capitalize,
  cellWidth,
  clip,
  kvLine,
  LEFT_PANE_WIDTH,
  mergeColumns,
  padCells,
  PANE_GAP,
  renderSubTabBar,
  RUNNING_STATE,
  safeText,
  SGR_BOLD,
  SGR_CYAN,
  SGR_DIM,
  SGR_GREEN,
  SGR_RED,
  SGR_YELLOW,
  shortHash,
  SPLIT_MIN_COLUMNS,
  windowStart,
} from './view-helpers.ts';

/**
 * Inputs for rendering the Repo or All Boxes split pane.
 */
export type BoxSplitInput = {
  /**
   * Active immutable view state.
   */
  view: TuiView;

  /**
   * Boxes to list in the left pane.
   */
  boxes: ReadonlyArray<TuiBox>;

  /**
   * Title shown above the box list.
   */
  heading: string;

  /**
   * Available vertical region.
   */
  region: SectionRegion;
};

/**
 * Renders the Repo or All Boxes split pane (or stacked single-column view on narrow terminals).
 */
export function renderBoxSplit(input: BoxSplitInput, ctx: RenderContext): Array<string> {
  const { view, boxes, heading, region } = input;
  if (region.budget <= 0) {
    return [];
  }

  const split = ctx.width >= SPLIT_MIN_COLUMNS;
  const leftWidth = split ? LEFT_PANE_WIDTH : ctx.width;
  const gapWidth = cellWidth(PANE_GAP);
  const rightWidth = split ? Math.max(1, ctx.width - LEFT_PANE_WIDTH - gapWidth) : ctx.width;
  const leftBudget = split
    ? region.budget
    : Math.min(region.budget, Math.max(2, Math.floor(region.budget * 0.5)));
  const left = renderBoxList(
    { boxes, heading, view, width: leftWidth, budget: leftBudget, startRow: region.startRow },
    ctx,
  );
  const selected = boxes[view.selectedIndex];
  const rightBudget = split ? region.budget : Math.max(0, region.budget - left.length - 1);
  if (!split && rightBudget <= 0) {
    return left.slice(0, region.budget);
  }

  const rightPanel: PanelRegion = {
    width: rightWidth,
    startRow: split ? region.startRow : region.startRow + left.length + 1,
    startCol: split ? ctx.inset + LEFT_PANE_WIDTH + gapWidth + 1 : ctx.inset + 1,
    budget: rightBudget,
  };
  const right = renderBoxDetails(selected, view, rightPanel, ctx);
  if (split) {
    return mergeColumns(left, right, { leftWidth, budget: region.budget }, ctx.paint);
  }

  return [...left, ctx.paint('─'.repeat(ctx.width), SGR_DIM), ...right].slice(0, region.budget);
}

/**
 * Renders the machine-wide Sessions section across all running boxes.
 */
export function renderSessionsSection(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  const lines: Array<string> = [
    ctx.paint(clip(`Sessions across running boxes (${view.sessions.length})`, ctx.width), SGR_BOLD),
  ];
  if (view.sessions.length === 0) {
    lines.push(
      '',
      ctx.paint(
        clip('No running boxes with sessions. Start a box in 1 Repo or 2 All.', ctx.width),
        SGR_DIM,
      ),
    );
    return lines.slice(0, region.budget);
  }

  if (region.budget < 2) {
    return lines;
  }

  lines.push(
    ctx.paint(
      clip('  WORKSPACE        BOX              SESSION      PROGRAM     DTACH    CONV', ctx.width),
      SGR_DIM,
    ),
  );
  const windowSize = region.budget - 2;
  if (windowSize <= 0) {
    return lines;
  }

  const first = windowStart(view.selectedIndex, view.sessions.length, windowSize);
  const count = Math.min(windowSize, view.sessions.length - first);
  for (let offset = 0; offset < count; offset++) {
    const index = first + offset;
    const entry = view.sessions[index];
    if (entry === undefined) {
      continue;
    }

    ctx.hits.push({
      row: region.startRow + lines.length,
      startCol: ctx.inset + 1,
      endCol: ctx.inset + ctx.width,
      target: { kind: 'row', index },
    });
    lines.push(formatSessionTableRow(entry, index === view.selectedIndex, ctx.width, ctx.paint));
  }

  return lines;
}

/**
 * Renders the scrollable list of boxes and records click targets for each visible row.
 */
function renderBoxList(
  input: {
    boxes: ReadonlyArray<TuiBox>;
    heading: string;
    view: TuiView;
    width: number;
    budget: number;
    startRow: number;
  },
  ctx: RenderContext,
): Array<string> {
  const { boxes, heading, view, width, budget, startRow } = input;
  if (budget <= 0) {
    return [];
  }

  const lines: Array<string> = [
    ctx.paint(clip(`${safeText(heading)} (${boxes.length})`, width), SGR_BOLD),
  ];
  if (boxes.length === 0) {
    if (budget > 1) {
      const hint = view.snapshot.image?.present
        ? 'No boxes yet. Press n to create one.'
        : 'No base image yet. Press Enter to build.';
      lines.push(ctx.paint(clip(hint, width), SGR_DIM));
    }

    return lines;
  }

  const windowSize = budget - 1;
  if (windowSize <= 0) {
    return lines;
  }

  const first = windowStart(view.selectedIndex, boxes.length, windowSize);
  const showWorkspace = view.section === 'all';
  const count = Math.min(windowSize, boxes.length - first);
  for (let offset = 0; offset < count; offset++) {
    const index = first + offset;
    const box = boxes[index];
    if (box === undefined) {
      continue;
    }

    ctx.hits.push({
      row: startRow + lines.length,
      startCol: ctx.inset + 1,
      endCol: ctx.inset + width,
      target: { kind: 'row', index },
    });
    lines.push(
      formatBoxListRow(
        box,
        { selected: index === view.selectedIndex, showWorkspace, width },
        ctx.paint,
      ),
    );
  }

  return lines;
}

/**
 * Formats one row in the box list pane.
 */
function formatBoxListRow(
  box: TuiBox,
  options: { selected: boolean; showWorkspace: boolean; width: number },
  paint: Paint,
): string {
  const prefix = options.selected ? theme.branch : theme.rail;
  const dot = boxStateGlyph(box);
  const tag = options.showWorkspace ? ` [${safeText(box.workspaceName)}]` : '';
  const firstAgent = box.agents[0];
  const agent = firstAgent !== undefined ? ` ${safeText(firstAgent)}` : '';
  const plain = clip(`${prefix}${dot} ${safeText(box.name)}${agent}${tag}`, options.width);
  if (options.selected) {
    return paint(plain, theme.accent);
  }

  if (box.status === 'error' || box.status === 'missing-state') {
    return paint(plain, SGR_RED);
  }

  return plain;
}

/**
 * Renders the detail pane for the highlighted box with Overview / Sessions / Network sub-tabs.
 */
function renderBoxDetails(
  box: TuiBox | undefined,
  view: TuiView,
  panel: PanelRegion,
  ctx: RenderContext,
): Array<string> {
  const budget = panel.budget ?? ctx.height;
  if (budget <= 0) {
    return [];
  }

  if (box === undefined) {
    return renderEmptyBoxDetails(view, panel.width, ctx.paint).slice(0, budget);
  }

  const header = `${safeText(box.workspaceName)} / ${safeText(box.name)}  (${safeText(box.state ?? box.status)})`;
  const headerLine = ctx.paint(clip(header, panel.width), SGR_BOLD);
  if (budget < 2) {
    return [headerLine];
  }

  const subBar = renderSubTabBar(
    BOX_SUBTABS.map(capitalize),
    BOX_SUBTABS.indexOf(view.boxSubTab),
    { width: panel.width, startRow: panel.startRow + 1, startCol: panel.startCol },
    ctx,
  );
  const lines: Array<string> = [
    headerLine,
    subBar,
    '',
    ...renderBoxTabBody(box, view.boxSubTab, panel.width, ctx.paint),
  ];
  return lines.slice(0, budget);
}

/**
 * Renders the body lines for a box detail pane according to health and active sub-tab.
 */
function renderBoxTabBody(
  box: TuiBox,
  subTab: TuiView['boxSubTab'],
  width: number,
  paint: Paint,
): Array<string> {
  if (box.status === 'error' || box.status === 'missing-state') {
    const lines = [paint(clip(`! ${safeText(box.message ?? box.status)}`, width), SGR_RED)];
    if (box.machine !== null) {
      lines.push(kvLine('Machine', box.machine, width, paint));
    }

    return lines;
  }

  if (subTab === 'overview') {
    return renderBoxOverview(box, width, paint);
  }

  if (subTab === 'sessions') {
    return renderBoxSessionsTab(box, width, paint);
  }

  const hosts = (box.network?.hosts ?? []).map(safeText);
  return [
    kvLine('Policy', box.network?.mode ?? 'unknown', width, paint),
    kvLine('Allowed', hosts.length > 0 ? hosts.join(', ') : 'none (offline)', width, paint),
    kvLine('Mounts', 'transcripts/ only (no host repo share)', width, paint),
  ];
}

/**
 * Formats key-value overview lines for a ready or incomplete box.
 */
function renderBoxOverview(box: TuiBox, width: number, paint: Paint): Array<string> {
  const landedPart = box.landed !== null ? `, landed ${shortHash(box.landed)}` : '';
  const gitSummary =
    box.branch === null
      ? 'scratch (/work)'
      : `${safeText(box.branch)} (base ${shortHash(box.base)}${landedPart})`;
  const safeHosts = (box.network?.hosts ?? []).map(safeText);
  const hostSuffix = safeHosts.length > 0 ? ` (${safeHosts.join(', ')})` : '';
  const networkSummary =
    box.network === null ? 'unknown' : `${safeText(box.network.mode)}${hostSuffix}`;
  const safeAgents = box.agents.map(safeText);
  const safeAccess = box.access.map(safeText);
  const lines = [
    kvLine('State', box.state ?? 'unknown', width, paint),
    kvLine('Workspace', box.workspacePath ?? box.workspaceName, width, paint),
    kvLine('Git', gitSummary, width, paint),
    kvLine('Agents', safeAgents.length > 0 ? safeAgents.join(', ') : 'none', width, paint),
    kvLine('Network', networkSummary, width, paint),
    kvLine('Access', safeAccess.length > 0 ? safeAccess.join('; ') : 'none', width, paint),
  ];
  if (box.machine !== null) {
    lines.push(kvLine('Machine', box.machine, width, paint));
  }

  return lines;
}

/**
 * Formats the sessions list inside a single box's detail pane.
 */
function renderBoxSessionsTab(box: TuiBox, width: number, paint: Paint): Array<string> {
  if (box.sessions.length === 0) {
    return [
      paint(clip('No recorded terminal sessions yet.', width), SGR_DIM),
      paint(clip('Press Enter to attach or S for a named session.', width), SGR_DIM),
    ];
  }

  return box.sessions.map((session) => {
    const live = sessionLiveLabel(session.running);
    const row = `${safeText(session.name)} (${safeText(session.program)}) · ${live} · ${safeText(session.conversationState)}`;
    return paint(clip(row, width), session.running ? SGR_GREEN : SGR_DIM);
  });
}

/**
 * Renders setup guidance in the right pane when no boxes exist in the active view.
 */
function renderEmptyBoxDetails(view: TuiView, width: number, paint: Paint): Array<string> {
  const imageLine = view.snapshot.image?.present
    ? paint(clip('1. Base image ready', width), SGR_GREEN)
    : paint(clip('1. Build the base image: press Enter or 5 -> b', width), SGR_YELLOW);
  const readyAgents = view.snapshot.auth
    .filter((subject) => subject.ready)
    .map((subject) => safeText(subject.id));
  const authLine =
    readyAgents.length > 0
      ? paint(clip(`2. Ready agents: ${readyAgents.join(', ')}`, width), SGR_GREEN)
      : paint(clip('2. Sign in to an agent: press 4 -> c', width), SGR_YELLOW);
  return [
    paint(clip('Getting started', width), SGR_BOLD),
    '',
    imageLine,
    authLine,
    paint(clip('3. Press n to create and attach a new box', width), SGR_CYAN),
  ];
}

/**
 * Formats one row in the machine-wide Sessions table.
 */
function formatSessionTableRow(
  entry: TuiSessionEntry,
  selected: boolean,
  width: number,
  paint: Paint,
): string {
  const prefix = selected ? theme.branch : theme.rail;
  const live = sessionLiveLabel(entry.session.running, '?');
  const row = [
    padCells(safeText(entry.box.workspaceName), 15),
    padCells(safeText(entry.box.name), 15),
    padCells(safeText(entry.session.name), 11),
    padCells(safeText(entry.session.program), 10),
    padCells(live, 7),
    safeText(entry.session.conversationState),
  ].join('  ');
  const full = clip(prefix + row, width);
  return selected ? paint(full, theme.accent) : full;
}

/**
 * Picks the single-character state glyph for a box row.
 */
function boxStateGlyph(box: TuiBox): string {
  if (box.status === 'error' || box.status === 'missing-state') {
    return '!';
  }

  if (box.status === 'incomplete') {
    return '◌';
  }

  return box.state === RUNNING_STATE ? '●' : '○';
}

/**
 * Returns the liveness text for a recorded box session.
 */
function sessionLiveLabel(running: boolean | null, unprobed = 'unprobed'): string {
  if (running === null) {
    return unprobed;
  }

  return running ? 'live' : 'ended';
}
