import type { TuiModal, TuiView } from './model.types.ts';
import type { RenderContext, SectionRegion } from './view-helpers.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { theme } from '../../output/style.ts';
import { AGENT_LABELS } from '../wizard/catalog.ts';
import { SESSION_PROGRAMS } from './actions.ts';
import { LAND_MODES } from './landing-actions.ts';
import {
  clip,
  kvInputLine,
  kvLine,
  safeText,
  SGR_BOLD,
  SGR_DIM,
  SGR_RED,
  SGR_YELLOW,
} from './view-helpers.ts';

/**
 * Renders the active interactive modal overlay.
 */
export function renderModal(
  view: TuiView,
  modal: TuiModal,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  if (region.budget <= 0) {
    return [];
  }

  if (modal.kind === 'new-box') {
    return renderNewBoxModal(modal, view, ctx).slice(0, region.budget);
  }

  if (modal.kind === 'new-session') {
    return renderNewSessionModal(modal, view, ctx).slice(0, region.budget);
  }

  if (modal.kind === 'landing-mode') {
    return renderLandingModeModal(modal, view, region, ctx);
  }

  return renderRemoveModal(modal, view, ctx).slice(0, region.budget);
}

/**
 * Renders the New Box modal overlay.
 */
function renderNewBoxModal(
  modal: Extract<TuiModal, { kind: 'new-box' }>,
  view: TuiView,
  ctx: RenderContext,
): Array<string> {
  const agent = AGENT_NAMES[modal.agentIndex] ?? 'claude';
  const label = AGENT_LABELS[agent];
  const lines: Array<string> = [
    ctx.paint(clip('New agent box', ctx.width), SGR_BOLD),
    ctx.paint(
      clip('Use ↑/↓ to choose agent, type optional box name, Tab to toggle network.', ctx.width),
      SGR_DIM,
    ),
    '',
    kvLine('Agent', `${label} (${agent})`, ctx.width, ctx.paint),
    kvLine(
      'Network',
      modal.network === 'off' ? 'off (truly offline)' : 'restricted (default)',
      ctx.width,
      ctx.paint,
    ),
    kvInputLine('Box name', { value: modal.name, cursor: modal.cursor }, ctx.width, ctx.paint),
  ];
  if (modal.error !== null) {
    lines.push(ctx.paint(clip(`! ${safeText(modal.error)}`, ctx.width), SGR_YELLOW));
  }

  lines.push('', ctx.paint(clip(`$ ${safeText(view.previewCommand)}`, ctx.width), theme.accent));
  return lines;
}

/**
 * Renders the New Named Session modal overlay.
 */
function renderNewSessionModal(
  modal: Extract<TuiModal, { kind: 'new-session' }>,
  view: TuiView,
  ctx: RenderContext,
): Array<string> {
  const program = SESSION_PROGRAMS[modal.programIndex] ?? 'shell';
  const title = `New named session in ${safeText(modal.box.workspaceName)}/${safeText(modal.box.name)}`;
  const lines: Array<string> = [
    ctx.paint(clip(title, ctx.width), SGR_BOLD),
    ctx.paint(
      clip('Use ↑/↓ to pick program, type session name (-s), Enter to attach.', ctx.width),
      SGR_DIM,
    ),
    '',
    kvLine('Program', program, ctx.width, ctx.paint),
    kvInputLine('Session', { value: modal.name, cursor: modal.cursor }, ctx.width, ctx.paint),
  ];
  if (modal.error !== null) {
    lines.push(ctx.paint(clip(`! ${safeText(modal.error)}`, ctx.width), SGR_YELLOW));
  }

  lines.push('', ctx.paint(clip(`$ ${safeText(view.previewCommand)}`, ctx.width), theme.accent));
  return lines;
}

/**
 * Renders the mode picker shared by Diff and Land.
 */
function renderLandingModeModal(
  modal: Extract<TuiModal, { kind: 'landing-mode' }>,
  view: TuiView,
  region: SectionRegion,
  ctx: RenderContext,
): Array<string> {
  const name = safeText(modal.box.name);
  const title = modal.verb === 'diff' ? `Review diff for ${name}` : `Land commits from ${name}`;
  const instructions =
    modal.verb === 'diff'
      ? 'Choose the mode you plan to use when landing.'
      : 'Use the mode you reviewed. Press D from the box list to review a different mode.';
  const lines: Array<string> = [
    ctx.paint(clip(title, ctx.width), SGR_BOLD),
    ctx.paint(clip(instructions, ctx.width), SGR_DIM),
    '',
  ];
  for (let index = 0; index < LAND_MODES.length; index++) {
    const mode = LAND_MODES[index];
    if (mode === undefined || lines.length >= region.budget) {
      continue;
    }

    const selected = index === modal.modeIndex;
    ctx.hits.push({
      row: region.startRow + lines.length,
      startCol: ctx.inset + 1,
      endCol: ctx.inset + ctx.width,
      target: { kind: 'modal-option', index },
    });
    const line = clip((selected ? theme.branch : theme.rail) + safeText(mode.label), ctx.width);
    lines.push(selected ? ctx.paint(line, theme.accent) : line);
  }

  lines.push('', ctx.paint(clip(`$ ${safeText(view.previewCommand)}`, ctx.width), theme.accent));
  return lines.slice(0, region.budget);
}

/**
 * Renders the Remove Box confirmation modal overlay.
 */
function renderRemoveModal(
  modal: Extract<TuiModal, { kind: 'remove' }>,
  view: TuiView,
  ctx: RenderContext,
): Array<string> {
  const title = `Remove box ${safeText(modal.box.workspaceName)}/${safeText(modal.box.name)}`;
  return [
    ctx.paint(clip(title, ctx.width), SGR_RED),
    ctx.paint(
      clip('Deletes VM and staging repo; archives box.json and transcripts.', ctx.width),
      SGR_DIM,
    ),
    '',
    kvLine('Force', modal.force ? 'yes (--force)' : 'no (press f to toggle)', ctx.width, ctx.paint),
    '',
    ctx.paint(clip(`$ ${safeText(view.previewCommand)}`, ctx.width), theme.accent),
  ];
}
