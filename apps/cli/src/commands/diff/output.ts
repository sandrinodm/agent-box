import type { GitReview } from '@agent-box/git';

import { escapeOutput } from '@agent-box/smolvm';
import { fstatSync, writeSync } from 'node:fs';

import { diagnostic } from '../../output/terminal.ts';

/**
 * POSIX standard output file descriptor, written directly via `writeSync` to bypass stream
 * buffering.
 */
const STDOUT_FD = 1;

/**
 * POSIX standard error file descriptor, used to write the review summary synchronously.
 */
const STDERR_FD = 2;

/**
 * Reject closed output descriptors before any host setup can reuse their descriptor numbers.
 */
export const assertReviewOutputsOpen = (): void => {
  try {
    fstatSync(STDOUT_FD);
    fstatSync(STDERR_FD);
  } catch {
    throw reviewOutputError();
  }
};

/**
 * Write the entire review to the CLI's output descriptors. A failed or partial write throws before
 * the prepared review can authorize landing.
 */
export const printGitReview = (review: GitReview, stat: boolean): undefined => {
  const body = (stat ? review.stat : review.diff) || 'No changes to display.\n';
  writeReviewOutput(STDOUT_FD, body.endsWith('\n') ? body : `${body}\n`);

  const { candidate, destRef, mode, result } = review.token;
  const target = escapeOutput(destRef);
  const details = [`Reviewed ${candidate} for ${target} (${mode}, result ${result}).`];
  for (const path of review.executablePaths) {
    details.push(`Execution-sensitive path: ${path}`);
  }

  writeReviewOutput(STDERR_FD, diagnostic('Review', details.join('\n')) + '\n');
};

/**
 * Writes the `abx diff --stat --json` document to stdout. A failed or partial write throws before
 * the review can authorize landing.
 */
export const printReviewJson = (box: string, review: GitReview): undefined => {
  const { mode } = review.token;
  const document = {
    box,
    mode,
    commits: review.commits,
    files: review.files,
    reviewRecorded: true,
  };
  writeReviewOutput(STDOUT_FD, JSON.stringify(document, null, 2) + '\n');
};

/**
 * Writes the full UTF-8 text to `descriptor` in a loop until all bytes are flushed, throwing
 * `reviewOutputError()` on any write failure or zero-length write.
 */
const writeReviewOutput = (descriptor: number, text: string): void => {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const count = writeSync(descriptor, bytes, offset, bytes.length - offset);
      if (count < 1) {
        throw new Error('Zero-length review write.');
      }

      offset += count;
    }
  } catch {
    throw reviewOutputError();
  }
};

/**
 * Builds the error thrown when stdout or stderr is closed or rejects a review write before landing
 * authorization can be recorded.
 */
const reviewOutputError = (): Error =>
  new Error('Could not write the complete Git review. Run abx diff again.');
