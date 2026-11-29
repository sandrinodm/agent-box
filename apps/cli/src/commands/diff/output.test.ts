import type { GitReview } from '@agent-box/git';

import * as fs from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:fs', { spy: true });

import { parseJsonOutput } from '../json.fixture.ts';
import { printReviewJson } from './output.ts';

const REVIEW: GitReview = {
  token: {
    base: 'a'.repeat(40),
    candidate: 'b'.repeat(40),
    mode: 'squash',
    result: 'c'.repeat(40),
    destRef: 'refs/heads/main',
    expectedDestTip: 'a'.repeat(40),
  },
  diff: '',
  stat: '',
  files: [
    { path: 'src/app.ts', added: 3, removed: 1 },
    { path: 'logo.png', added: null, removed: null },
  ],
  commits: 2,
  executablePaths: [],
};

describe('printReviewJson', () => {
  it('writes the diffstat document to stdout', () => {
    const chunks: Array<string> = [];
    const write = vi
      .spyOn(fs, 'writeSync')
      .mockImplementation(
        (descriptor: number, buffer: unknown, offset?: unknown, length?: unknown) => {
          expect(descriptor).toBe(1);
          if (!(buffer instanceof Uint8Array) || typeof offset !== 'number') {
            throw new TypeError('Unexpected write.');
          }

          const size = typeof length === 'number' ? length : buffer.length - offset;
          chunks.push(Buffer.from(buffer.subarray(offset, offset + size)).toString('utf8'));
          return size;
        },
      );
    try {
      printReviewJson('fix-auth', REVIEW);
    } finally {
      write.mockRestore();
    }

    expect(parseJsonOutput(chunks.join(''))).toEqual({
      box: 'fix-auth',
      mode: 'squash',
      commits: 2,
      files: REVIEW.files,
      reviewRecorded: true,
    });
  });
});
