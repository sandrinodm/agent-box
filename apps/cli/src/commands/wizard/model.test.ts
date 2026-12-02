import { describe, expect, it } from 'vite-plus/test';

import type { WizardBox, WizardOutcome, WizardReadiness } from './types.ts';

import { createWizard } from './model.ts';

const ENTER = 13;
const ESCAPE = 27;
const NO_IMAGE: WizardReadiness = { image: undefined, ready: [] };
const SIGNED_OUT: WizardReadiness = { image: ['claude', 'pi'], ready: ['pi'] };
const READY: WizardReadiness = {
  image: ['claude', 'codex', 'opencode', 'pi', 'agy', 'cursor'],
  ready: ['claude', 'codex', 'opencode', 'pi', 'agy', 'cursor'],
};
const BOXES: Array<WizardBox> = [
  { id: 'box-zeta', name: 'zeta', state: 'stopped', branch: 'agent/zeta' },
  { id: 'box-beta', name: 'beta', state: 'running', branch: 'agent/beta' },
  { id: 'box-alpha', name: 'alpha', state: 'stopped', branch: 'agent/alpha' },
  { id: 'box-gamma', name: 'gamma', state: 'running', branch: 'agent/gamma' },
];

type Wizard = ReturnType<typeof createWizard>;

describe('wizard model', () => {
  it('puts the image build first with badges when no image is installed', () => {
    const wizard = createWizard({ mode: 'git', readiness: NO_IMAGE, boxes: [] });
    expect(rows(wizard)).toEqual([
      'Build an image [required]',
      'Launch an agent [needs an image]',
      'Open a shell [needs an image]',
      'Review work [no boxes]',
      'Land work [no boxes]',
      'List boxes',
      'Stop a box [no boxes]',
      'Delete a box [no boxes]',
      'Set up authentication',
      'Workspace',
    ]);

    pick(wizard, 'Launch an agent');
    expect(wizard.view().title).toBe('Choose an agent to build');
    expect(wizard.needsCheckout()).toBe(false);
    pick(wizard, 'Codex');
    expect(printed(wizard)).toEqual({
      kind: 'keep',
      command: 'abx image build codex',
      args: ['image', 'build', 'codex'],
    });
  });

  it('never adds workspace flags to an image build reached from a launch', () => {
    const wizard = createWizard({
      mode: 'forced-scratch',
      directory: '/tmp/work',
      readiness: NO_IMAGE,
    });
    pick(wizard, 'Open a shell');
    pick(wizard, 'All available agents');
    expect(printed(wizard)).toMatchObject({ command: 'abx image build' });
  });

  it('marks agents missing from the image or without a sign-in', () => {
    const wizard = createWizard({ mode: 'git', readiness: SIGNED_OUT, boxes: [] });
    expect(rows(wizard).slice(0, 2)).toEqual(['Launch an agent', 'Open a shell']);
    pick(wizard, 'Launch an agent');
    expect(rows(wizard)).toEqual([
      'Claude Code [no sign-in]',
      'Codex [not in image]',
      'OpenCode [not in image]',
      'Pi',
      'Antigravity [not in image]',
      'Cursor [not in image]',
    ]);

    pick(wizard, 'Codex');
    expect(printed(wizard)).toMatchObject({
      command: 'abx image build claude codex pi',
      args: ['image', 'build', 'claude', 'codex', 'pi'],
    });
  });

  it('lets an agent without a sign-in continue to the box step', () => {
    const wizard = createWizard({ mode: 'git', readiness: SIGNED_OUT, boxes: BOXES });
    pick(wizard, 'Launch an agent');
    pick(wizard, 'Claude Code');
    pick(wizard, 'alpha');
    expect(printed(wizard)).toMatchObject({ command: 'abx claude alpha' });
  });

  it('shows no badges when everything is ready', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    expect(rows(wizard).join()).not.toContain('[');
    pick(wizard, 'Launch an agent');
    expect(rows(wizard).join()).not.toContain('[');
  });

  it('degrades to no badges and stateless rows when smolvm could not be asked', () => {
    const boxes = BOXES.map(({ id, name, branch }) => ({ id, name, branch }));
    const wizard = createWizard({ mode: 'git', boxes });
    expect(rows(wizard)[0]).toBe('Launch an agent');
    pick(wizard, 'Open a shell');
    expect(rows(wizard)).toEqual([
      'New box…',
      'alpha · agent/alpha',
      'beta · agent/beta',
      'gamma · agent/gamma',
      'zeta · agent/zeta',
    ]);
  });

  it('falls back to the optional name input without a box list', () => {
    const wizard = createWizard({ mode: 'git' });
    pick(wizard, 'Open a shell');
    expect(wizard.view()).toMatchObject({ kind: 'input', title: 'Box name (optional)' });
    expect(wizard.handleKey(ENTER)).toBe('redraw');
    expect(printed(wizard)).toMatchObject({ command: 'abx shell' });
  });

  it('lists running boxes first, then by name, after New box…', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Open a shell');
    expect(wizard.view().title).toBe('Choose a box');
    expect(rows(wizard)).toEqual([
      'New box…',
      'beta · running · agent/beta',
      'gamma · running · agent/gamma',
      'alpha · stopped · agent/alpha',
      'zeta · stopped · agent/zeta',
    ]);
  });

  it('offers only existing boxes for review', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Review work');
    expect(rows(wizard)[0]).toBe('beta · running · agent/beta');
    expect(rows(wizard)).not.toContain('New box…');
    pick(wizard, 'zeta');
    expect(wizard.view().trail).toEqual(['Review work', 'zeta']);
    expect(printed(wizard)).toMatchObject({ command: 'abx diff zeta', args: ['diff', 'zeta'] });
  });

  it('names an existing box explicitly and repeats the workspace flags', () => {
    const boxes = [{ id: 'box-alpha', name: 'alpha', state: 'running' }];
    const wizard = createWizard({
      mode: 'forced-scratch',
      directory: '/tmp/two words',
      readiness: READY,
      boxes,
    });
    pick(wizard, 'Launch an agent');
    pick(wizard, 'Codex');
    pick(wizard, 'alpha · running');
    expect(printed(wizard)).toEqual({
      kind: 'keep',
      command: "abx -C '/tmp/two words' --no-git codex alpha",
      args: ['-C', '/tmp/two words', '--no-git', 'codex', 'alpha'],
    });
  });

  it('requires a new, unused name for New box…', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Open a shell');
    pick(wizard, 'New box…');
    expect(wizard.view()).toMatchObject({ kind: 'input', title: 'New box name' });
    wizard.handleKey(ENTER);
    expect(wizard.view()).toMatchObject({ error: 'Enter a name for the new box.' });
    type(wizard, 'alpha');
    wizard.handleKey(ENTER);
    expect(wizard.view()).toMatchObject({ kind: 'input' });
    expect(wizard.view()).toHaveProperty('error', expect.stringContaining('already exists'));
    for (const _ of 'alpha') {
      wizard.handleKey(127);
    }

    type(wizard, 'fresh');
    wizard.handleKey(ENTER);
    expect(printed(wizard)).toMatchObject({ command: 'abx shell fresh', args: ['shell', 'fresh'] });
  });

  it('asks for a new box name directly when the workspace has no boxes', () => {
    const shell = createWizard({ mode: 'git', readiness: READY, boxes: [] });
    pick(shell, 'Open a shell');
    expect(shell.view()).toMatchObject({ kind: 'input', title: 'New box name' });
    shell.handleKey(ENTER);
    expect(shell.view()).toHaveProperty('error', 'Enter a name for the new box.');

    const review = createWizard({ mode: 'git', readiness: READY, boxes: [] });
    expect(rows(review)).toContain('Review work [no boxes]');
    pick(review, 'Review work');
    expect(review.view()).toMatchObject({ kind: 'menu', title: 'Choose an action' });
  });

  it('restores the picker selection on back', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Open a shell');
    pick(wizard, 'gamma · running · agent/gamma');
    wizard.handleKey(ESCAPE);
    expect(wizard.view()).toMatchObject({ title: 'Choose a box', selected: 2 });
    wizard.handleKey(ESCAPE);
    pick(wizard, 'Open a shell');
    expect(wizard.view()).toMatchObject({ title: 'Choose a box', selected: 2 });
  });

  it('explains scratch boxes once in a header on every page, not in descriptions', () => {
    const wizard = createWizard({ mode: 'scratch', readiness: READY, boxes: BOXES });
    const pages = [wizard.view()];
    pick(wizard, 'Launch an agent');
    pages.push(wizard.view());
    pick(wizard, 'Codex');
    pages.push(wizard.view());
    pick(wizard, 'New box…');
    pages.push(wizard.view());
    type(wizard, 'fresh');
    wizard.handleKey(ENTER);
    pages.push(wizard.view());
    for (const page of pages) {
      expect(page.header).toContain('empty /work');
      expect(page.description ?? '').not.toContain('/work that persists');
      expect(page.description ?? '').not.toContain('Host files');
    }

    expect(createWizard({ mode: 'git' }).view().header).toBeUndefined();
  });

  it('offers Print command and Run command on the preview', () => {
    const wizard = createWizard({ mode: 'git' });
    pick(wizard, 'List boxes');
    expect(rows(wizard)).toEqual(['Print command', 'Run command']);
    const view = wizard.view();
    expect(view.kind === 'preview' && view.items[0]?.detail).toBe('Print it and exit');
  });
});

function rows(wizard: Wizard): Array<string> {
  const view = wizard.view();
  if (view.kind === 'input') {
    return [];
  }

  return view.items.map(({ label, badge }) => (badge ? `${label} [${badge}]` : label));
}

function pick(wizard: Wizard, label: string): void {
  const view = wizard.view();
  const index =
    view.kind === 'input'
      ? -1
      : view.items.findIndex(
          (item) => item.label === label || item.label.startsWith(label + ' · '),
        );
  if (index < 0) {
    throw new Error(`No row ${label} in ${rows(wizard).join(', ')}`);
  }

  wizard.selectOption(index);
}

function type(wizard: Wizard, text: string): void {
  for (const character of text) {
    wizard.handleKey(character.charCodeAt(0));
  }
}

function printed(wizard: Wizard): WizardOutcome {
  expect(wizard.view().kind).toBe('preview');
  const outcome = wizard.handleKey(ENTER);
  if (outcome === 'redraw' || outcome === 'unchanged') {
    throw new Error('The preview did not finish the wizard');
  }

  return outcome;
}

describe('wizard model, full loop', () => {
  it('lists every action in Git and hides Git-only ones in scratch', () => {
    expect(rows(createWizard({ mode: 'git' }))).toEqual([
      'Launch an agent',
      'Open a shell',
      'Review work',
      'Land work',
      'List boxes',
      'Stop a box',
      'Delete a box',
      'Set up authentication',
      'Build an image',
      'Workspace',
    ]);
    expect(rows(createWizard({ mode: 'scratch' }))).toEqual([
      'Launch an agent',
      'Open a shell',
      'List boxes',
      'Stop a box',
      'Delete a box',
      'Set up authentication',
      'Build an image',
      'Workspace',
    ]);
  });

  it('recommends authentication second when no agent in the image is signed in', () => {
    const readiness = { image: ['claude'], ready: [] };
    const wizard = createWizard({ mode: 'git', readiness, boxes: BOXES });
    expect(rows(wizard).slice(0, 3)).toEqual([
      'Launch an agent',
      'Set up authentication [recommended]',
      'Open a shell',
    ]);
  });

  it('lands with a chosen mode and offers the matching review first', () => {
    const wizard = createWizard({
      mode: 'git',
      directory: '/tmp/repo',
      readiness: READY,
      boxes: BOXES,
    });
    pick(wizard, 'Land work');
    expect(rows(wizard)).not.toContain('New box…');
    pick(wizard, 'alpha');
    expect(rows(wizard).map((row) => row.split(' · ')[0])).toEqual([
      'Fast-forward',
      'Squash',
      'Merge',
    ]);
    pick(wizard, 'Squash');
    expect(wizard.view().trail).toEqual(['Land work', 'alpha', 'Squash']);
    expect(rows(wizard)).toEqual(['Print command', 'Run command', 'Review first']);
    expect(wizard.view()).toMatchObject({ command: 'abx -C /tmp/repo land alpha --squash' });

    wizard.selectOption(2);
    expect(wizard.handleKey(ENTER)).toBe('redraw');
    expect(rows(wizard)).toEqual(['Print command', 'Run command']);
    expect(printed(wizard)).toEqual({
      kind: 'keep',
      command: 'abx -C /tmp/repo diff alpha --squash',
      args: ['-C', '/tmp/repo', 'diff', 'alpha', '--squash'],
    });
  });

  it('lands fast-forward without a mode flag', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Land work');
    pick(wizard, 'zeta');
    pick(wizard, 'Fast-forward');
    expect(printed(wizard)).toMatchObject({ args: ['land', 'zeta'] });
  });

  it('stops a box, listing running boxes first', () => {
    const wizard = createWizard({ mode: 'forced-scratch', readiness: READY, boxes: BOXES });
    pick(wizard, 'Stop a box');
    expect(rows(wizard).map((row) => row.split(' · ')[0])).toEqual([
      'beta',
      'gamma',
      'alpha',
      'zeta',
    ]);
    pick(wizard, 'beta');
    expect(printed(wizard)).toMatchObject({ args: ['--no-git', 'stop', 'beta'] });
  });

  it('deletes a box without adding --force and says what is archived', () => {
    const wizard = createWizard({ mode: 'git', readiness: READY, boxes: BOXES });
    pick(wizard, 'Delete a box');
    pick(wizard, 'alpha');
    expect(wizard.view().description).toContain('record and transcripts are archived');
    expect(wizard.view().description).toContain('--force');
    expect(printed(wizard)).toMatchObject({ command: 'abx rm alpha', args: ['rm', 'alpha'] });
  });

  it('lists sign-in methods with status labels and previews only the needed flags', () => {
    const readiness: WizardReadiness = {
      ...READY,
      auth: {
        opencode: [{ provider: 'openai', mode: 'api-key', access: 'masked', status: 'verified' }],
      },
    };
    const wizard = createWizard({ mode: 'git', readiness, boxes: BOXES });
    pick(wizard, 'Set up authentication');
    pick(wizard, 'OpenCode');
    expect(rows(wizard)).toEqual([
      'anthropic / api-key · masked [unverified]',
      'openai / api-key · masked',
      'openai / chatgpt · masked [unverified]',
    ]);
    pick(wizard, 'openai / api-key · masked');
    expect(wizard.view().description).toContain('prompts on this terminal');
    expect(printed(wizard)).toMatchObject({
      command: 'abx auth set opencode --provider openai',
    });
  });

  it('previews access and mode only when a method needs them', () => {
    const wizard = createWizard({ mode: 'forced-scratch', directory: '/tmp/work' });
    pick(wizard, 'Set up authentication');
    pick(wizard, 'Claude Code');
    expect(rows(wizard)).toEqual([
      'anthropic / oauth-token · masked [unverified]',
      'anthropic / api-key · masked [unverified]',
      'anthropic / login · global [experimental]',
      'anthropic / login · local [unverified]',
    ]);
    pick(wizard, 'anthropic / login · local');
    expect(printed(wizard)).toMatchObject({
      args: ['auth', 'set', 'claude', '--mode', 'login', '--access', 'local'],
    });
  });

  it('signs in host-managed logins with abx auth login', () => {
    const wizard = createWizard({ mode: 'git' });
    pick(wizard, 'Set up authentication');
    pick(wizard, 'Codex');
    pick(wizard, 'openai / device · masked');
    expect(wizard.view().description).toContain('abx auth login');
    expect(printed(wizard)).toMatchObject({ args: ['auth', 'login', 'codex', '--mode', 'device'] });
  });

  it('shows this workspace or every workspace', () => {
    const current = createWizard({ mode: 'forced-scratch' });
    pick(current, 'Workspace');
    expect(rows(current)).toEqual(['This folder', 'All workspaces']);
    pick(current, 'This folder');
    expect(printed(current)).toMatchObject({ args: ['--no-git', 'workspace'] });

    const all = createWizard({ mode: 'git' });
    pick(all, 'Workspace');
    pick(all, 'All workspaces');
    expect(printed(all)).toMatchObject({ args: ['workspace', 'ls'] });
  });
});
