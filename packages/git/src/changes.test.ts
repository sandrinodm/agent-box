import { describe, expect, it } from 'vite-plus/test';

import { withFixture, changeFile, reviewFixture } from './git.fixture.ts';

describe('safeDisplay', () => {
  it('escapes control characters in box-authored patch text', () => {
    withFixture((fixture) => {
      const candidate = changeFile(fixture, 'tracked.txt', '\u001b]52;payload\u0007\n');
      const review = reviewFixture(fixture, candidate);
      expect(review.diff).toContain(String.raw`\u{1b}]52;payload\u{7}`);
      expect(review.diff).not.toContain('\u001b');
    });
  });
});
