import type { TuiClickTarget, TuiView } from './model.types.ts';
import type { TuiSection } from './tui.types.ts';
import type { HitRegion, Paint, RenderContext, SectionRegion } from './view-helpers.ts';

import { paint as rendition, theme } from '../../output/style.ts';
import { SECTIONS } from './model.ts';
import { renderBoxSplit, renderSessionsSection } from './view-boxes.ts';
import { renderAuthSection, renderSystemSection } from './view-env.ts';
import {
  cellWidth,
  clip,
  RUNNING_STATE,
  safeText,
  SGR_ACTIVE_TAB,
  SGR_BOLD,
  SGR_CYAN,
  SGR_DIM,
  SGR_GREEN,
  SGR_RED,
  SGR_YELLOW,
  SHORT_HASH_LENGTH,
} from './view-helpers.ts';
import { renderModal } from './view-modals.ts';

/**
 * Control Sequence Introducer prefix for alternate-screen drawing.
 */
const CSI = '\u001b[';

/**
 * Minimum terminal width that adds a 2-column outer margin.
 */
const INSET_MIN_COLUMNS = 56;

/**
 * Outer horizontal margin in spaces on wide viewports.
 */
const WIDE_INSET = 2;

/**
 * One rendered frame of the TUI plus its mouse click hit-tester.
 */
export type TuiFrame = {
  /**
   * Synchronized ANSI frame string to write to the alternate screen.
   */
  text: string;

  /**
   * Resolves a 1-based terminal `(column, row)` click to a semantic TUI target.
   */
  targetAt: (column: number, row: number) => TuiClickTarget | undefined;
};

/**
 * Viewport bounds used to filter and clamp recorded click targets.
 */
type HitBounds = {
  /**
   * Physical terminal columns.
   */
  columns: number;

  /**
   * Physical terminal rows.
   */
  height: number;

  /**
   * First 1-based row of the scrollable body region.
   */
  bodyStart: number;

  /**
   * Last 1-based row of the scrollable body region (inclusive).
   */
  bodyEnd: number;
};

/**
 * Renders one synchronized frame of the full-environment TUI, adapting cleanly between wide
 * split-pane viewports (>= 84 columns) and narrow single-column terminals.
 */
export function renderTui(view: TuiView, columns: number, rows: number, color: boolean): TuiFrame {
  const safeColumns = Math.max(1, columns);
  const inset = safeColumns >= INSET_MIN_COLUMNS ? WIDE_INSET : 0;
  const width = Math.max(1, safeColumns - inset * 2 - 1);
  const height = Math.max(1, rows);
  const ctx: RenderContext = {
    width,
    height,
    inset,
    paint: (text, style) => rendition(text, style, color),
    hits: [],
  };
  const headerLines = buildHeaderLines(view, ctx);
  const footerLines = buildFooterLines(view, ctx);
  const bodyBudget = Math.max(0, height - headerLines.length - footerLines.length);
  const region: SectionRegion = { startRow: headerLines.length + 1, budget: bodyBudget };
  const bodyLines = renderBody(view, region, ctx);
  const lines: Array<string> = [...headerLines, ...bodyLines.slice(0, bodyBudget)];
  while (lines.length < height - footerLines.length) {
    lines.push('');
  }

  lines.push(...footerLines);
  const hits = clampHits(ctx.hits, {
    columns: safeColumns,
    height,
    bodyStart: region.startRow,
    bodyEnd: region.startRow + bodyBudget - 1,
  });
  const margin = ' '.repeat(inset);
  const text =
    CSI +
    'H' +
    lines
      .slice(0, height)
      .map((line) => margin + line + CSI + 'K')
      .join('\r\n') +
    CSI +
    'J';
  return {
    text,
    targetAt: (col, row) => findHit(hits, col, row),
  };
}

/**
 * Builds the top header rows (nav bar, context strip, optional workspace warning, divider).
 */
function buildHeaderLines(view: TuiView, ctx: RenderContext): Array<string> {
  const lines: Array<string> = [renderNavBar(view, ctx, 1), renderContextStrip(view, ctx)];
  const warning = view.snapshot.repo?.warning;
  if (warning !== undefined && warning.length > 0) {
    lines.push(ctx.paint(clip(`⚠ ${safeText(warning)}`, ctx.width), SGR_YELLOW));
  }

  lines.push(ctx.paint('─'.repeat(ctx.width), SGR_DIM));
  return lines;
}

/**
 * Dispatches body rendering to the open modal or active section when rows are available.
 */
function renderBody(view: TuiView, region: SectionRegion, ctx: RenderContext): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  return view.modal !== null
    ? renderModal(view, view.modal, region, ctx)
    : renderSectionBody(view, region, ctx);
}

/**
 * Renders the top navigation bar with clickable section tabs 1..5 and running VM summary.
 */
function renderNavBar(view: TuiView, ctx: RenderContext, row: number): string {
  const runningCount = view.snapshot.boxes.filter((box) => box.state === RUNNING_STATE).length;
  const badge = clip(theme.badge, ctx.width);
  const badgeWidth = cellWidth(badge);
  if (badgeWidth + 2 > ctx.width) {
    return ctx.paint(badge, theme.accent);
  }

  const parts: Array<string> = [ctx.paint(badge, theme.accent) + '  '];
  let col = ctx.inset + 1 + badgeWidth + 2;
  let used = badgeWidth + 2;

  for (let index = 0; index < SECTIONS.length; index++) {
    const section = SECTIONS[index];
    if (section === undefined) {
      continue;
    }

    const label = sectionLabel(section, index + 1, view);
    const disabled = section === 'repo' && view.snapshot.repo === null;
    const active = view.section === section;
    const token = active ? `[${label}]` : ` ${label} `;
    const tokenWidth = cellWidth(token);
    const separator = parts.length > 1 ? 1 : 0;
    if (used + separator + tokenWidth > ctx.width) {
      break;
    }

    if (separator > 0) {
      parts.push(' ');
      col += 1;
      used += 1;
    }

    if (!disabled) {
      ctx.hits.push({
        row,
        startCol: col,
        endCol: col + tokenWidth - 1,
        target: { kind: 'section', section },
      });
    }

    parts.push(paintTab(token, active, disabled, ctx.paint));
    col += tokenWidth;
    used += tokenWidth;
  }

  const telemetry = runningCount > 0 ? `● ${runningCount} running` : '○ 0 running';
  const telemetryWidth = cellWidth(telemetry);
  if (used + telemetryWidth + 2 <= ctx.width) {
    const gap = ctx.width - used - telemetryWidth;
    parts.push(' '.repeat(gap) + ctx.paint(telemetry, runningCount > 0 ? SGR_GREEN : SGR_DIM));
  }

  return parts.join('');
}

/**
 * Builds the short label of one top-level tab.
 */
function sectionLabel(section: TuiSection, number: number, view: TuiView): string {
  if (section === 'repo') {
    return `${number} Repo`;
  }

  if (section === 'all') {
    return `${number} All(${view.snapshot.boxes.length})`;
  }

  if (section === 'sessions') {
    return `${number} Sessions`;
  }

  if (section === 'auth') {
    return `${number} Auth`;
  }

  return `${number} System`;
}

/**
 * Renders the single-line repo / environment context strip beneath the nav bar.
 */
function renderContextStrip(view: TuiView, ctx: RenderContext): string {
  const { repo, image, repoUnavailableReason } = view.snapshot;
  const left = formatRepoStrip(repo, repoUnavailableReason);
  const right = formatImageStrip(image);
  const leftWidth = cellWidth(left);
  const rightWidth = cellWidth(right);
  const needsAttention = repo !== null && (repo.dirtyCount === null || repo.dirtyCount > 0);
  const leftStyle = needsAttention ? SGR_YELLOW : SGR_CYAN;
  if (leftWidth + rightWidth + 3 <= ctx.width) {
    const gap = ctx.width - leftWidth - rightWidth;
    const rightStyle = image?.present ? SGR_GREEN : SGR_YELLOW;
    return ctx.paint(left, leftStyle) + ' '.repeat(gap) + ctx.paint(right, rightStyle);
  }

  return ctx.paint(clip(left, ctx.width), leftStyle);
}

/**
 * Formats the left side of the context strip describing the active Git repo or scratch folder.
 */
function formatRepoStrip(
  repo: TuiView['snapshot']['repo'],
  unavailableReason: string | null,
): string {
  if (repo === null) {
    return `Global mode · ${safeText(unavailableReason ?? 'outside workspace')}`;
  }

  const name = safeText(repo.name);
  if (repo.kind === 'scratch') {
    return `${name} · scratch (${safeText(repo.checkoutPath)})`;
  }

  const branch = safeText(repo.branch ?? 'detached');
  const head = repo.head !== null ? safeText(repo.head).slice(0, SHORT_HASH_LENGTH) : 'unborn';
  const dirty = formatDirtySuffix(repo.dirtyCount);
  return `${name} · git ${branch} @ ${head}${dirty}`;
}

/**
 * Formats the working-tree status suffix, distinguishing unavailable status from a clean tree.
 */
function formatDirtySuffix(dirtyCount: number | null): string {
  if (dirtyCount === null) {
    return ' · ? status unavailable';
  }

  if (dirtyCount > 0) {
    return ` · ! ${dirtyCount} uncommitted`;
  }

  return '';
}

/**
 * Formats the right side of the context strip summarizing the installed base image.
 */
function formatImageStrip(image: TuiView['snapshot']['image']): string {
  if (image === null) {
    return 'image: damaged';
  }

  if (!image.present) {
    return 'image: not built';
  }

  return `image: ${safeText(image.template ?? 'ready')} (${image.agents.length} agents)`;
}

/**
 * Dispatches body rendering to the active top-level section.
 */
function renderSectionBody(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (view.section === 'repo') {
    return renderBoxSplit(
      { view, boxes: view.repoBoxes, heading: 'Boxes in this workspace', region },
      ctx,
    );
  }

  if (view.section === 'all') {
    return renderBoxSplit(
      { view, boxes: view.snapshot.boxes, heading: 'All workspaces', region },
      ctx,
    );
  }

  if (view.section === 'sessions') {
    return renderSessionsSection(view, region, ctx);
  }

  if (view.section === 'auth') {
    return renderAuthSection(view, region, ctx);
  }

  return renderSystemSection(view, region, ctx);
}

/**
 * Builds the bottom status/notice line, CLI preview line, and contextual keybinding guide.
 */
function buildFooterLines(view: TuiView, ctx: RenderContext): Array<string> {
  const lines: Array<string> = [];
  if (view.notice !== null) {
    const style = view.notice.kind === 'error' ? SGR_RED : SGR_GREEN;
    const message = `${theme.foot}${safeText(view.notice.message)}`;
    lines.push(ctx.paint(clip(message, ctx.width), style));
  }

  lines.push(
    ctx.paint('─'.repeat(ctx.width), SGR_DIM),
    ctx.paint(clip(`$ ${safeText(view.previewCommand)}`, ctx.width), SGR_DIM),
    renderKeyGuide(view, ctx.width, ctx.paint),
  );
  return lines;
}

/**
 * Formats the contextual key guide for the active section or modal.
 */
function renderKeyGuide(view: TuiView, width: number, paint: Paint): string {
  const pairs = keyGuidePairs(view);
  const plain = pairs.map(([key, action]) => `${key} ${action}`).join('  ');
  if (cellWidth(plain) > width) {
    return paint(clip(plain, width), SGR_DIM);
  }

  return pairs
    .map(([key, action]) => paint(key, SGR_BOLD) + paint(` ${action}`, SGR_DIM))
    .join('  ');
}

/**
 * Selects keybinding hint pairs for the active modal or section.
 */
function keyGuidePairs(view: TuiView): Array<[string, string]> {
  if (view.modal !== null) {
    return parseGuide(modalGuideSpec(view.modal));
  }

  if (view.section === 'repo' || view.section === 'all') {
    return parseGuide(
      '1-5:view|Tab:tab|Enter:connect|n:new|s:shell|d:diff|D:diff mode|l:land|x:stop|r:rm|X:stop all|q:quit',
    );
  }

  if (view.section === 'sessions') {
    return parseGuide('1-5:view|Enter:attach|n:new session|x:stop box|R:refresh|q:quit');
  }

  if (view.section === 'auth') {
    const spec =
      view.authSubTab === 'agents'
        ? '1-5:view|Tab:renewals|c:set|o:login|v:verify|q:quit'
        : '1-5:view|Tab:agents|f:refresh|x:revoke|R:reload|q:quit';
    return parseGuide(spec);
  }

  return parseGuide(systemGuideSpec(view.systemSubTab));
}

/**
 * Returns the compact key-guide spec string for an open modal.
 */
function modalGuideSpec(modal: NonNullable<TuiView['modal']>): string {
  const { kind } = modal;
  if (kind === 'new-box') {
    return '↑↓:agent|Tab:net|Enter:create|Esc:cancel';
  }

  if (kind === 'new-session') {
    return '↑↓:program|Enter:attach|Esc:cancel';
  }

  if (kind === 'landing-mode') {
    return `↑↓:mode|Enter:${modal.verb}|Esc:cancel`;
  }

  return 'f:toggle --force|Enter:remove|Esc:cancel';
}

/**
 * Returns the compact key-guide spec string for a System sub-tab.
 */
function systemGuideSpec(subTab: TuiView['systemSubTab']): string {
  if (subTab === 'image') {
    return '1-5:view|Tab:tab|b:build|B:rebuild|q:quit';
  }

  if (subTab === 'workspaces') {
    return '1-5:view|Tab:tab|l:link|n:new ws|q:quit';
  }

  return '1-5:view|Tab:tab|R:refresh|q:quit';
}

/**
 * Parses a pipe-delimited `key:action` specification into key-guide pairs.
 */
function parseGuide(spec: string): Array<[string, string]> {
  return spec.split('|').map((entry) => {
    const sep = entry.indexOf(':');
    return sep < 0 ? [entry, ''] : [entry.slice(0, sep), entry.slice(sep + 1)];
  });
}

/**
 * Styles a top-level section tab according to its active and disabled states.
 */
function paintTab(token: string, active: boolean, disabled: boolean, paint: Paint): string {
  if (active) {
    return paint(token, SGR_ACTIVE_TAB);
  }

  if (disabled) {
    return paint(token, SGR_DIM);
  }

  return token;
}

/**
 * Filters recorded hit-regions to visible frame rows and clamps columns to physical bounds.
 */
function clampHits(hits: ReadonlyArray<HitRegion>, bounds: HitBounds): Array<HitRegion> {
  const kept: Array<HitRegion> = [];
  for (const hit of hits) {
    const validRow =
      hit.target.kind === 'section'
        ? hit.row >= 1 && hit.row <= bounds.height
        : hit.row >= bounds.bodyStart && hit.row <= bounds.bodyEnd && hit.row <= bounds.height;
    if (!validRow) {
      continue;
    }

    const startCol = Math.max(1, hit.startCol);
    const endCol = Math.min(bounds.columns, hit.endCol);
    if (startCol <= endCol) {
      kept.push({ ...hit, startCol, endCol });
    }
  }

  return kept;
}

/**
 * Looks up the first hit region matching a 1-based terminal `(col, row)` coordinate.
 */
function findHit(
  hits: ReadonlyArray<HitRegion>,
  col: number,
  row: number,
): TuiClickTarget | undefined {
  for (const hit of hits) {
    if (hit.row === row && col >= hit.startCol && col <= hit.endCol) {
      return hit.target;
    }
  }

  return undefined;
}
