import { describe, expect, it } from 'vite-plus/test';

import type { WizardView } from './types.ts';

import { renderWizard } from './view.ts';

const menu: WizardView = {
  kind: 'menu',
  name: 'actions',
  title: 'Choose an action',
  trail: [],
  items: ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'].map((label) => ({
    label,
    detail: 'Example',
  })),
  selected: 4,
};
const field: WizardView = {
  kind: 'input',
  verb: 'shell',
  title: 'Box name',
  trail: ['Open a shell'],
  value: 'a-long-box-name',
  cursor: 12,
  error: 'Names must start with a lowercase letter or digit.',
};
const preview: WizardView = {
  kind: 'preview',
  args: ['shell', 'a'.repeat(40)],
  title: 'Preview command',
  trail: ['Open a shell'],
  command: 'abx shell ' + 'a'.repeat(40),
  selected: 0,
  items: [{ label: 'Print command' }, { label: 'Run command' }],
};
const SCRATCH_HEADER = 'Scratch boxes start with an empty /work that persists.';
const landing: WizardView = {
  kind: 'preview',
  args: ['land', 'alpha', '--squash'],
  title: 'Preview command',
  trail: ['Land work', 'alpha', 'Squash'],
  command: 'abx land alpha --squash',
  selected: 2,
  items: [
    { label: 'Print command' },
    { label: 'Run command' },
    { label: 'Review first', detail: 'abx diff alpha --squash' },
  ],
};
const badged: WizardView = {
  kind: 'menu',
  name: 'actions',
  title: 'Choose an action',
  header: SCRATCH_HEADER,
  description: 'Prepare the guest image used for new boxes.',
  trail: [],
  items: [
    { label: 'Build an image', badge: 'required' },
    { label: 'Launch an agent', badge: 'needs an image' },
    { label: 'List boxes' },
  ],
  selected: 0,
};

describe('wizard layout', () => {
  it('scrolls the active item into view and shows position without color', () => {
    const frame = renderWizard(menu, { columns: 35, rows: 7 }, false).text;
    expect(frame).toContain('├─ Fifth');
    expect(frame).toContain('5 / 6');
    expect(frame).not.toContain('First');
    expect(frame).not.toContain('\u001b[1m');
  });

  it('keeps each frame inside the terminal at small sizes and after shrinking', () => {
    for (const view of [menu, field, preview, badged, landing]) {
      for (const rows of [1, 2, 3, 6, 7, 12, 16, 24]) {
        for (const columns of [1, 2, 10, 27, 49, 80, 140]) {
          const frame = renderWizard(view, { columns, rows }, true).text;
          const lines = frame.replaceAll(/\u001b\[[0-9;]*[A-Za-z]/gu, '').split('\r\n');
          expect(lines.length).toBeLessThanOrEqual(rows);
          for (const line of lines) {
            expect(line.length).toBeLessThanOrEqual(columns);
          }
        }
      }
    }
  });

  it('shows badges after their labels and the header above the description', () => {
    const lines = renderWizard(badged, { columns: 80, rows: 24 }, false).text.split('\r\n');
    expect(lines.some((line) => line.includes('├─ Build an image  required'))).toBe(true);
    expect(lines.some((line) => line.includes('│  Launch an agent  needs an image'))).toBe(true);
    const header = lines.findIndex((line) => line.includes(SCRATCH_HEADER));
    const description = lines.findIndex((line) => line.includes('Prepare the guest image'));
    expect(header).toBeGreaterThan(0);
    expect(description).toBe(header + 1);
    const colored = renderWizard(badged, { columns: 80, rows: 24 }, true).text;
    expect(colored).toContain('\u001b[33m  needs an image\u001b[0m');
  });

  it('keeps the header in a short terminal and clips a badge that does not fit', () => {
    expect(renderWizard(badged, { columns: 80, rows: 9 }, false).text).toContain(SCRATCH_HEADER);
    const narrow = renderWizard(badged, { columns: 27, rows: 24 }, false).text;
    expect(narrow).toContain('│  Launch an agent  nee…');
  });

  it('shows the review button of a land preview with its command', () => {
    const frame = renderWizard(landing, { columns: 80, rows: 24 }, false);
    expect(frame.text).toContain('├─ Review first');
    expect(frame.text).toContain('└─ abx diff alpha --squash');
    const row = frame.text.split('\r\n').findIndex((line) => line.includes('Review first')) + 1;
    expect(frame.optionAt(5, row)).toBe(2);
  });

  it('maps clicks to the scrolled options and ignores their surroundings', () => {
    const frame = renderWizard(menu, { columns: 35, rows: 7 }, false);
    const selectedRow = frame.text.split('\r\n').findIndex((line) => line.includes('├─ Fifth')) + 1;
    expect(frame.optionAt(4, selectedRow)).toBe(4);
    expect(frame.optionAt(4, selectedRow + 1)).toBe(5);
    expect(frame.optionAt(1, selectedRow)).toBeUndefined();
    expect(frame.optionAt(4, 1)).toBeUndefined();
    expect(frame.optionAt(4, 7)).toBeUndefined();
  });

  it('requires room to display a complete command before running it', () => {
    for (const [width, height] of [
      [23, 5],
      [80, 3],
    ] as const) {
      const frame = renderWizard(preview, { columns: width, rows: height }, false);
      expect(frame.canRun).toBe(false);
      expect(frame.text).toContain('Resize');
    }

    expect(renderWizard(preview, { columns: 23, rows: 16 }, false).canRun).toBe(true);
  });

  it('gives a long command enough lines and keeps the caret visible in a narrow editor', () => {
    const frame = renderWizard(preview, { columns: 27, rows: 16 }, false).text;
    expect(frame.match(/a{5,}/gu)?.join('')).toBe('a'.repeat(40));
    expect(renderWizard(field, { columns: 10, rows: 7 }, false).text).toContain('▏');
  });
});
