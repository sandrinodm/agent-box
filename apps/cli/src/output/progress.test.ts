import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  beginActivity,
  endActivity,
  failActivity,
  failStep,
  formatDuration,
  redirectProgress,
  reportLine,
  settle,
  step,
} from './progress.ts';

type Capture = { lines: Array<string>; ticks: Array<string> };

const capture = (interactive = true): Capture => {
  const result: Capture = { lines: [], ticks: [] };
  redirectProgress({
    interactive: () => interactive,
    color: () => false,
    write: (line) => {
      result.lines.push(line);
    },
    ticker: {
      start: (lead, label) => {
        result.ticks.push(`start ${lead}${label}`);
      },
      print: (text) => {
        result.lines.push(text.replace(/\n$/u, ''));
      },
      stop: () => {
        result.ticks.push('stop');
      },
    },
  });
  return result;
};

afterEach(() => {
  redirectProgress();
});

describe('step report', () => {
  it('draws a tree of finished steps under a header and closes it with the result', () => {
    const output = capture();
    beginActivity('Image build', 'claude, codex');
    step('Boot build machine');
    step('Pack image');
    endActivity('Image ready');
    expect(output.lines).toEqual([
      '[abx]  Image build  claude, codex',
      '├─ ✓ Boot build machine',
      '├─ ✓ Pack image',
      '└─ Image ready',
    ]);
    expect(output.ticks).toEqual([
      'start ├─ Boot build machine',
      'stop',
      'start ├─ Pack image',
      'stop',
    ]);
  });

  it('prints one plain line per lasting step when stderr is not a terminal', () => {
    const output = capture(false);
    beginActivity('Image build');
    step('Wait for the lock', { transient: true });
    step('Boot build machine');
    expect(reportLine('note')).toBe(false);
    expect(failStep('broken')).toBe(false);
    step('Pack image');
    endActivity('Image ready');
    step('After the activity');
    expect(output).toEqual({ lines: ['abx: Boot build machine', 'abx: Pack image'], ticks: [] });
  });

  it('prints nothing for steps outside an activity when stderr is not a terminal', () => {
    const output = capture(false);
    step('Stray step');
    beginActivity('Stop');
    failActivity();
    step('After a failure');
    expect(output.lines).toEqual([]);
  });

  it('leaves nothing behind when only transient steps ran', () => {
    const output = capture();
    beginActivity('claude', 'fix-auth');
    step('Open fix-auth', { transient: true });
    step('Prepare the session', { transient: true });
    endActivity('Attaching to fix-auth', { ifShown: true });
    expect(output.lines).toEqual([]);
    expect(output.ticks).toContain('start ├─ Open fix-auth');
  });

  it('shows the header once a lasting step starts after a transient one', () => {
    const output = capture();
    beginActivity('claude', 'fix-auth');
    step('Open fix-auth', { transient: true });
    step('Start fix-auth');
    endActivity('Attaching to fix-auth', { ifShown: true });
    expect(output.lines).toEqual([
      '[abx]  claude  fix-auth',
      '├─ ✓ Start fix-auth',
      '└─ Attaching to fix-auth',
    ]);
  });

  it('marks the step that failed rather than the cleanup that follows it', () => {
    const output = capture();
    beginActivity('Image build');
    step('Install base packages');
    failStep();
    step('Remove build machines', { transient: true });
    failActivity();
    expect(output.lines).toEqual(['[abx]  Image build', '├─ ✗ Install base packages']);
  });

  it('keeps the report open after a failed item and explains it on the rail', () => {
    const output = capture();
    beginActivity('Remove', 'a, b');
    step('Delete a');
    failStep('Box a is running.');
    step('Delete b');
    endActivity('Deleted 1 box.');
    expect(output.lines).toEqual([
      '[abx]  Remove  a, b',
      '├─ ✗ Delete a',
      '│  Box a is running.',
      '├─ ✓ Delete b',
      '└─ Deleted 1 box.',
    ]);
  });

  it('gives a failure without an open step its own failed line', () => {
    const output = capture();
    beginActivity('Remove', 'a, b');
    step('Delete a');
    settle();
    failStep('b: Box b is running.');
    failActivity();
    expect(output.lines).toEqual([
      '[abx]  Remove  a, b',
      '├─ ✓ Delete a',
      '├─ ✗ b: Box b is running.',
    ]);
  });

  it('prints notices above the spinner and joins nested reports', () => {
    const output = capture();
    beginActivity('Auth verify', 'claude');
    step('Stream one Haiku request with the key');
    beginActivity('Ignored');
    reportLine('API usage charges may apply.');
    settle();
    endActivity();
    expect(output.lines).toEqual([
      '[abx]  Auth verify  claude',
      '│  API usage charges may apply.',
      '├─ ✓ Stream one Haiku request with the key',
      '└─ Done',
    ]);
  });
});

describe('formatDuration', () => {
  it('hides instant steps and scales from tenths to minutes', () => {
    expect(formatDuration(40)).toBe('');
    expect(formatDuration(1240)).toBe('1.2s');
    expect(formatDuration(41_600)).toBe('42s');
    expect(formatDuration(192_000)).toBe('3m 12s');
  });
});
