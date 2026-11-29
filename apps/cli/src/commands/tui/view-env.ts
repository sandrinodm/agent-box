import { hostSupportLabel } from '@agent-box/host-platform';

import type { TuiView } from './model.types.ts';
import type { TuiAuthSubject, TuiBoxRenewal, TuiWorkspaceRow } from './tui.types.ts';
import type { Paint, RenderContext, SectionRegion } from './view-helpers.ts';

import { theme } from '../../output/style.ts';
import { AUTH_SUBTABS, SYSTEM_SUBTABS } from './model.ts';
import {
  cellWidth,
  clip,
  kvLine,
  LEFT_PANE_WIDTH,
  mergeColumns,
  padCells,
  PANE_GAP,
  renderClickableRows,
  renderSubTabBar,
  safeText,
  SGR_BOLD,
  SGR_DIM,
  SGR_GREEN,
  SGR_RED,
  SGR_YELLOW,
  SPLIT_MIN_COLUMNS,
} from './view-helpers.ts';

/**
 * Renders the Auth section (Agents & Providers or Active Box Renewals).
 */
export function renderAuthSection(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  const subBar = sectionSubBar(
    ['Agents & Providers', `Box Renewals (${view.snapshot.renewals.length})`],
    AUTH_SUBTABS.indexOf(view.authSubTab),
    region.startRow,
    ctx,
  );
  if (region.budget < 2) {
    return [subBar];
  }

  const sub: SectionRegion = { startRow: region.startRow + 2, budget: region.budget - 2 };
  const body =
    view.authSubTab === 'renewals'
      ? renderRenewalsTable(view, sub, ctx)
      : renderAuthAgentsPane(view, sub, ctx);
  return [subBar, '', ...body];
}

/**
 * Renders the System section (Base Image, Workspaces Registry, Host Readiness).
 */
export function renderSystemSection(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  const subBar = sectionSubBar(
    ['Base Image', `Workspaces (${view.snapshot.workspaces.length})`, 'Host & Readiness'],
    SYSTEM_SUBTABS.indexOf(view.systemSubTab),
    region.startRow,
    ctx,
  );
  if (region.budget < 2) {
    return [subBar];
  }

  if (view.systemSubTab === 'image') {
    return [subBar, '', ...renderImageSubTab(view, ctx)];
  }

  if (view.systemSubTab === 'workspaces') {
    const sub: SectionRegion = { startRow: region.startRow + 2, budget: region.budget - 2 };
    return [subBar, '', ...renderWorkspacesSubTab(view, sub, ctx)];
  }

  return [subBar, '', ...renderHostSubTab(view, ctx)];
}

/**
 * Renders the Agents & Providers split or stacked pane with bounded hit regions.
 */
function renderAuthAgentsPane(
  view: TuiView,
  subRegion: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (subRegion.budget <= 0) {
    return [];
  }

  const err = view.snapshot.authError;
  const header =
    err !== null ? [paintLine(ctx, `! Auth inspection error: ${safeText(err)}`, SGR_RED)] : [];
  const bodyBudget = Math.max(0, subRegion.budget - header.length);
  if (bodyBudget <= 0) {
    return header.slice(0, subRegion.budget);
  }

  const split = ctx.width >= SPLIT_MIN_COLUMNS;
  const leftWidth = split ? LEFT_PANE_WIDTH : ctx.width;
  const rightWidth = split
    ? Math.max(1, ctx.width - LEFT_PANE_WIDTH - cellWidth(PANE_GAP))
    : ctx.width;
  const leftBudget = split
    ? bodyBudget
    : Math.min(bodyBudget, Math.max(2, Math.floor(bodyBudget * 0.5)));
  const auth = view.snapshot.auth;
  const left = renderClickableRows(
    {
      items: auth,
      selectedIndex: view.selectedIndex,
      width: leftWidth,
      formatRow: (subject, selected) => formatAuthRow(subject, selected, leftWidth, ctx.paint),
    },
    { startRow: subRegion.startRow + header.length, budget: leftBudget },
    ctx,
  );
  const right = renderAuthDetails(auth[view.selectedIndex], rightWidth, ctx.paint);
  if (split) {
    return [...header, ...mergeColumns(left, right, { leftWidth, budget: bodyBudget }, ctx.paint)];
  }

  const rightBudget = Math.max(0, bodyBudget - left.length - 1);
  if (rightBudget <= 0) {
    return [...header, ...left].slice(0, subRegion.budget);
  }

  const sep = ctx.paint('─'.repeat(ctx.width), SGR_DIM);
  return [...header, ...left, sep, ...right.slice(0, rightBudget)];
}

/**
 * Formats one row in the Auth subjects list.
 */
function formatAuthRow(
  subject: TuiAuthSubject,
  selected: boolean,
  width: number,
  paint: Paint,
): string {
  const prefix = selected ? theme.branch : theme.rail;
  const text = `${prefix}${padCells(safeText(subject.label), 16)} ${authStatusLabel(subject)}`;
  const line = clip(text, width);
  if (selected) {
    return paint(line, theme.accent);
  }

  return subject.error ? paint(line, SGR_RED) : line;
}

/**
 * Formats the details of one authentication subject without showing any secret values.
 */
function renderAuthDetails(
  subject: TuiAuthSubject | undefined,
  width: number,
  paint: Paint,
): Array<string> {
  if (subject === undefined) {
    return [paint(clip('No authentication subjects available.', width), SGR_DIM)];
  }

  const cfg = subject.configured;
  const profile = cfg?.profile ? `, profile ${safeText(cfg.profile)}` : '';
  const configuredText =
    cfg === null
      ? 'none'
      : `${safeText(cfg.provider)} / ${safeText(cfg.mode)} (${safeText(cfg.access)}${profile})`;
  const lines: Array<string> = [paint(clip(safeText(subject.label), width), SGR_BOLD)];
  if (subject.error) {
    lines.push(paint(clip(`! ${safeText(subject.error)}`, width), SGR_RED));
  }

  lines.push(
    kvLine('In image', subject.inImage ? 'yes' : 'no', width, paint),
    kvLine('Configured', configuredText, width, paint),
    '',
    paint(clip('Modes', width), SGR_DIM),
  );
  for (const mode of subject.modes) {
    const mark = mode.configured ? ' *' : '';
    const summary = `${safeText(mode.provider)}/${safeText(mode.mode)} · ${safeText(mode.access ?? 'n/a')} · ${safeText(mode.status)}${mark}`;
    lines.push(
      paint(clip(summary, width), mode.configured ? SGR_GREEN : ''),
      paint(clip(`  ${safeText(mode.description)}`, width), SGR_DIM),
    );
  }

  return lines;
}

/**
 * Renders the Active Box Renewals table inside the Auth section.
 */
function renderRenewalsTable(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  const { renewalsStatus, renewalsError, renewals } = view.snapshot;
  if (renewalsStatus === 'unprobed') {
    return [paintLine(ctx, 'Press R to inspect live credential bindings and renewals.', SGR_DIM)];
  }

  if (renewalsStatus === 'unavailable') {
    const detail = safeText(renewalsError ?? 'unavailable');
    return [paintLine(ctx, `Could not inspect renewals: ${detail}`, SGR_RED)];
  }

  if (renewals.length === 0) {
    const empty = 'No running boxes with active credential bindings or renewal workers.';
    return [paintLine(ctx, empty, SGR_DIM)];
  }

  return renderClickableRows(
    {
      header: '  WORKSPACE      BOX            WORKER         CREDENTIALS',
      items: renewals,
      selectedIndex: view.selectedIndex,
      width: ctx.width,
      formatRow: (renewal, selected) => formatRenewalRow(renewal, selected, ctx.width, ctx.paint),
    },
    region,
    ctx,
  );
}

/**
 * Formats one row of the Active Box Renewals table.
 */
function formatRenewalRow(
  renewal: TuiBoxRenewal,
  selected: boolean,
  width: number,
  paint: Paint,
): string {
  const prefix = selected ? theme.branch : theme.rail;
  const errorText = renewal.error;
  const workerCell = errorText !== null ? 'err' : safeText(renewal.worker);
  const boundText =
    renewal.credentials.length > 0
      ? renewal.credentials.map((c) => `${safeText(c.agent)}:${safeText(c.state)}`).join(', ')
      : 'bound';
  const row = [
    padCells(safeText(renewal.workspaceName), 13),
    padCells(safeText(renewal.box), 13),
    padCells(workerCell, 13),
    errorText !== null ? safeText(errorText) : boundText,
  ].join('  ');
  const full = clip(prefix + row, width);
  if (selected) {
    return paint(full, theme.accent);
  }

  return errorText !== null ? paint(full, SGR_RED) : full;
}

/**
 * Renders the Base Image sub-tab inside the System section.
 */
function renderImageSubTab(view: TuiView, ctx: RenderContext): Array<string> {
  const { image } = view.snapshot;
  if (image === null) {
    return [
      paintLine(ctx, 'Base image metadata is damaged.', SGR_RED),
      paintLine(ctx, 'Press B to run abx image build --rebuild.', SGR_YELLOW),
    ];
  }

  if (!image.present) {
    return [
      paintLine(ctx, 'No base image is installed yet.', SGR_YELLOW),
      paintLine(ctx, 'Press b to build the pinned base template (abx image build).', SGR_DIM),
    ];
  }

  const agents = image.agents.map(safeText);
  const meta = image.metadataVersion === null ? '-' : `v${image.metadataVersion}`;
  return [
    paintLine(ctx, 'Active base template', SGR_BOLD),
    kvLine('Template', image.template ?? '-', ctx.width, ctx.paint),
    kvLine('Guest arch', image.guestArch ?? '-', ctx.width, ctx.paint),
    kvLine('Metadata', meta, ctx.width, ctx.paint),
    kvLine('Digest', image.digest ?? '-', ctx.width, ctx.paint),
    kvLine('Agents', agents.length > 0 ? agents.join(', ') : 'none', ctx.width, ctx.paint),
  ];
}

/**
 * Renders the registered Workspaces table inside the System section.
 */
function renderWorkspacesSubTab(
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  if (view.snapshot.workspaces.length === 0) {
    const hint =
      view.snapshot.repo !== null
        ? 'No registered workspaces yet. Press n to create one for this folder.'
        : 'No registered workspaces yet.';
    return [paintLine(ctx, hint, SGR_DIM)];
  }

  return renderClickableRows(
    {
      header: '  NAME            KIND     BOXES         STATUS          PATH',
      items: view.snapshot.workspaces,
      selectedIndex: view.selectedIndex,
      width: ctx.width,
      formatRow: (ws, selected) => formatWorkspaceRow(ws, selected, ctx.width, ctx.paint),
    },
    region,
    ctx,
  );
}

/**
 * Formats one row of the registered Workspaces table.
 */
function formatWorkspaceRow(
  workspace: TuiWorkspaceRow,
  selected: boolean,
  width: number,
  paint: Paint,
): string {
  const prefix = selected ? theme.branch : theme.rail;
  const counts = `${workspace.boxes.live} live/${workspace.boxes.archived} arch`;
  const row = [
    padCells(safeText(workspace.name), 14),
    padCells(safeText(workspace.kind ?? '-'), 7),
    padCells(counts, 13),
    padCells(safeText(workspace.status), 14),
    safeText(workspace.path ?? workspace.message ?? '-'),
  ].join('  ');
  const full = clip(prefix + row, width);
  if (selected) {
    return paint(full, theme.accent);
  }

  return workspace.status === 'ok' ? full : paint(full, SGR_YELLOW);
}

/**
 * Renders the Host & Readiness sub-tab inside the System section.
 */
function renderHostSubTab(view: TuiView, ctx: RenderContext): Array<string> {
  const { host } = view.snapshot;
  const backend = host.backendSupported
    ? (host.backendVersion ?? 'supported')
    : (host.backendError ?? 'unavailable');
  const platform = `${safeText(host.os)} ${safeText(host.arch)} -> linux/${safeText(host.guestArch)} (${safeText(hostSupportLabel(host.support))})`;
  const home = `${safeText(host.homePath)} (layout ${host.homeLayout ?? 'none'})`;
  const lines: Array<string> = [
    paintLine(ctx, 'Host readiness', SGR_BOLD),
    kvLine('Platform', platform, ctx.width, ctx.paint),
    kvLine('ABX_HOME', home, ctx.width, ctx.paint),
    kvLine('Backend', backend, ctx.width, ctx.paint),
    '',
    paintLine(ctx, 'Requirements', SGR_DIM),
  ];
  for (const item of host.requirements) {
    const [mark, style] = requirementAppearance(item.ok, item.required);
    const row = `  ${mark} ${padCells(safeText(item.name), 12)} ${safeText(item.detail)}`;
    lines.push(paintLine(ctx, row, style));
  }

  return lines;
}

/**
 * Renders a full-width sub-tab bar at `startRow`.
 */
function sectionSubBar(
  labels: ReadonlyArray<string>,
  activeIndex: number,
  startRow: number,
  ctx: RenderContext,
): string {
  return renderSubTabBar(
    labels,
    activeIndex,
    { width: ctx.width, startRow, startCol: ctx.inset + 1 },
    ctx,
  );
}

/**
 * Clips and paints a single line to the full viewport width.
 */
function paintLine(ctx: RenderContext, text: string, style: string): string {
  return ctx.paint(clip(text, ctx.width), style);
}

/**
 * Returns the status word shown next to an authentication subject.
 */
function authStatusLabel(subject: TuiAuthSubject): string {
  if (subject.error) {
    return 'error';
  }

  if (subject.configured === null) {
    return 'not set';
  }

  return subject.ready ? 'ready' : 'configured';
}

/**
 * Returns the status mark and SGR color pair for one host requirement row.
 */
function requirementAppearance(ok: boolean, required: boolean): readonly [string, string] {
  if (ok) {
    return ['✓', SGR_GREEN];
  }

  return required ? ['✗', SGR_RED] : ['·', SGR_DIM];
}
