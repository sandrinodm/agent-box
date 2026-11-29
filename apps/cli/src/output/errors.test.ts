import { AuthError } from '@agent-box/auth';
import { executablePathsUnconfirmed, GitError } from '@agent-box/git';
import { ImageError } from '@agent-box/images';
import { describe, expect, it } from 'vite-plus/test';

import { UsageError } from '../commands/usage-error.ts';
import { CliError } from './cli-error.ts';
import { classify, describeError, formatError } from './errors.ts';

describe('describeError', () => {
  it('tells the user to review again when a Git review is stale', () => {
    const cases = [
      'Invalid Git review.',
      'The staged Git review changed.',
      'The box commit changed since the review.',
      'The destination branch or tip changed since the review.',
    ];
    for (const message of cases) {
      const error = new GitError('review-stale', message);
      expect(describeError(error)).toBe(message + ' Run abx diff again.');
    }
  });

  it('names the review command for the requested landing mode', () => {
    const message = 'The review was prepared for a different landing mode.';
    const describeMode = (mode: 'fast-forward' | 'merge' | 'squash'): string =>
      describeError(new GitError('landing-mode-mismatch', message, mode));
    expect(describeMode('fast-forward')).toBe('Run abx diff to review the requested landing mode.');
    expect(describeMode('merge')).toBe(
      'Run abx diff --merge to review the requested landing mode.',
    );
    expect(describeMode('squash')).toBe(
      'Run abx diff --squash to review the requested landing mode.',
    );
  });

  it('leaves worktree failures as the package worded them', () => {
    const message = 'The destination has tracked or staged changes. Save them before landing.';
    expect(describeError(new GitError('dirty-worktree', message))).toBe(message);
    expect(describeError(new GitError('worktree-conflict', 'Overlap.'))).toBe('Overlap.');
  });

  it('keeps the package wording for unconfirmed execution-sensitive paths', () => {
    const error = executablePathsUnconfirmed(['Makefile', '.github/workflows/ci.yml']);
    expect(describeError(error)).toBe(
      'Confirm changes to these host or CI executable paths first:\n' +
        'Makefile\n.github/workflows/ci.yml',
    );
  });

  it('points image failures at the build command', () => {
    expect(
      describeError(new ImageError('image-missing', 'No offline base template is installed.')),
    ).toBe('No offline base template is installed. Run abx image build.');
    expect(
      describeError(new ImageError('image-invalid', 'Invalid offline template metadata.')),
    ).toBe('Invalid offline template metadata. Run abx image build --rebuild.');
    expect(
      describeError(new ImageError('image-changed', 'The offline template digest changed.')),
    ).toBe('The offline template digest changed. Run abx image build --rebuild.');
  });

  it('points authentication failures at the status command and the access flag', () => {
    const unavailable = new AuthError(
      'auth-unavailable',
      'codex authentication is unavailable.',
      'codex',
    );
    expect(describeError(unavailable)).toBe(
      'codex authentication is unavailable. Check abx auth status codex.',
    );
    expect(describeError(new AuthError('invalid-access', 'Access must be masked.'))).toBe(
      '--access requires masked, global or local.',
    );
  });

  it('keeps other errors unchanged', () => {
    expect(describeError(new Error('Plain failure.'))).toBe('Plain failure.');
  });
});

describe('formatError', () => {
  it('escapes control characters after adding the hint', () => {
    const error = new GitError('review-stale', 'Changed' + String.fromCharCode(27) + '[31m.');
    expect(formatError(error)).toBe('Changed' + String.raw`\u001b` + '[31m. Run abx diff again.');
    expect(formatError('text')).toBe('Unknown failure.');
  });
});

describe('classify', () => {
  it('passes package codes through and splits the remediation into the hint', () => {
    const stale = new GitError('review-stale', 'Invalid Git review.');
    expect(classify(stale)).toEqual({
      code: 'review-stale',
      message: 'Invalid Git review.',
      hint: 'Run abx diff again.',
      retryable: false,
    });
    const mismatch = new GitError('landing-mode-mismatch', 'Other mode.', 'squash');
    expect(classify(mismatch)).toMatchObject({
      code: 'landing-mode-mismatch',
      message: 'Other mode.',
      hint: 'Run abx diff --squash to review the requested landing mode.',
    });
    expect(classify(new ImageError('image-changed', 'Changed.')).code).toBe('image-changed');
    expect(classify(new AuthError('invalid-access', 'Bad.'))).toMatchObject({
      code: 'invalid-access',
      hint: null,
    });
  });

  it('classifies usage, CLI and unknown failures', () => {
    expect(classify(new UsageError('Bad flag.')).code).toBe('usage');
    expect(classify(new CliError('lock-busy', 'Locked.'))).toEqual({
      code: 'lock-busy',
      message: 'Locked.',
      hint: null,
      retryable: true,
    });
    const hinted = new CliError('no-box', 'No box t1.', { hint: 'Run abx ls.', retryable: true });
    expect(classify(hinted)).toEqual({
      code: 'no-box',
      message: 'No box t1.',
      hint: 'Run abx ls.',
      retryable: true,
    });
    expect(classify(new TypeError('broken')).code).toBe('internal');
    expect(classify(42).code).toBe('internal');
  });

  it('appends a CLI error hint to its text diagnostic', () => {
    expect(describeError(new CliError('no-box', 'No box t1.', { hint: 'Run abx ls.' }))).toBe(
      'No box t1. Run abx ls.',
    );
  });
});
