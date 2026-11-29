import { describe, expect, it } from 'vite-plus/test';

import { escapeOutput } from './output.ts';

describe('escapeOutput', () => {
  it('replaces control and direction characters with visible escapes', () => {
    expect(escapeOutput('a\u001b[31mb\u202ec\n')).toBe(String.raw`a\u001b[31mb\u202ec\u000a`);
  });

  it('leaves printable text unchanged and marks truncation', () => {
    expect(escapeOutput('plain text')).toBe('plain text');
    expect(escapeOutput('abcdef', 3)).toBe('abc\u2026');
  });

  it('escapes C0 and C1 controls, DEL, line separators and bidirectional overrides', () => {
    const cases: Array<[string, string]> = [
      ['\u0000', String.raw`\u0000`],
      ['\u001f', String.raw`\u001f`],
      ['\u007f', String.raw`\u007f`],
      ['\u0080', String.raw`\u0080`],
      ['\u009f', String.raw`\u009f`],
      ['\u2028', String.raw`\u2028`],
      ['\u2029', String.raw`\u2029`],
      ['\u202a', String.raw`\u202a`],
      ['\u202e', String.raw`\u202e`],
      ['\u2066', String.raw`\u2066`],
      ['\u2069', String.raw`\u2069`],
    ];
    for (const [character, escaped] of cases) {
      expect(escapeOutput(`a${character}b`)).toBe(`a${escaped}b`);
    }
  });

  it('keeps printable and non-ASCII text, including the characters next to escaped ranges', () => {
    for (const text of ['\u0020~', '\u00a0\u00e9', '\u2027\u202f', '\u2065\u206a', '日本語 🎉']) {
      expect(escapeOutput(text)).toBe(text);
    }
  });

  it('truncates only when the text is longer than the limit', () => {
    expect(escapeOutput('abc', 3)).toBe('abc');
    expect(escapeOutput('abcd', 3)).toBe('abc\u2026');
    expect(escapeOutput('')).toBe('');
    expect(escapeOutput('x'.repeat(1001))).toBe('x'.repeat(1000) + '\u2026');
    expect(escapeOutput('x'.repeat(1000))).toBe('x'.repeat(1000));
  });

  it('bounds the input before escaping, so the cut falls on original characters', () => {
    expect(escapeOutput('\u001b\u001b\u001b', 2)).toBe('\\u001b\\u001b\u2026');
  });
});
