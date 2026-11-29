import type { ImageErrorCode } from '@agent-box/images';

import { AuthError } from '@agent-box/auth';
import { GitError } from '@agent-box/git';
import { ImageError } from '@agent-box/images';
import { escapeOutput } from '@agent-box/smolvm';

import type { ErrorCode } from './cli-error.ts';

import { UsageError } from '../commands/usage-error.ts';
import { isCliError, isRetryable } from './cli-error.ts';

/**
 * The remediation for a review that does not match the current box or destination.
 */
const REVIEW_AGAIN = 'Run abx diff again.';

/**
 * The remediation for an installed image that is damaged or changed on disk.
 */
const REBUILD_IMAGE = 'Run abx image build --rebuild.';

/**
 * The remediation for each image failure.
 */
const IMAGE_HINTS: Readonly<Record<ImageErrorCode, string>> = {
  /**
   * Remediation when no offline base image has been built yet.
   */
  'image-missing': 'Run abx image build.',

  /**
   * Remediation when the installed image descriptor is unreadable or malformed.
   */
  'image-invalid': REBUILD_IMAGE,

  /**
   * Remediation when the installed image digest does not match its recorded verification.
   */
  'image-changed': REBUILD_IMAGE,
};

/**
 * Converts a failure to a terminal-safe CLI diagnostic, including the command that resolves it when
 * one is known. Anything that is not an Error becomes a fixed message.
 */
export const formatError = (error: unknown): string =>
  error instanceof Error ? escapeOutput(describeError(error)) : 'Unknown failure.';

/**
 * A failure as the JSON error envelope reports it.
 */
export type ClassifiedError = {
  /**
   * The stable failure code.
   */
  code: ErrorCode;

  /**
   * What went wrong, without the remediation.
   */
  message: string;

  /**
   * The command or step that resolves the failure, or null when none is known.
   */
  hint: string | null;

  /**
   * Whether running the same command again may succeed.
   */
  retryable: boolean;
};

/**
 * Assigns a failure its stable code: package codes verbatim, `usage` for a usage error, the code of
 * a `CliError`, and `internal` for anything else. Neither message nor hint is escaped.
 */
export const classify = (error: unknown): ClassifiedError => {
  if (!(error instanceof Error)) {
    return { code: 'internal', message: 'Unknown failure.', hint: null, retryable: false };
  }

  const { code, message, hint, retryable } = explain(error);
  return { code, message, hint: hint ?? null, retryable: retryable ?? isRetryable(code) };
};

/**
 * Adds the CLI's remediation to a failure reported by a package. Packages describe what went wrong
 * without naming commands; the command names and flags live here. A `CliError` gets its hint, and
 * other errors keep their message unchanged. The result is not escaped.
 */
export const describeError = (error: Error): string => {
  const { code, message, hint } = explain(error);
  if (hint === undefined) {
    return message;
  }

  // The landing remediation says everything the package message does.
  return code === 'landing-mode-mismatch' ? hint : `${message} ${hint}`;
};

/**
 * A failure split into its code, its message and the remediation the CLI knows for it.
 */
type Explained = {
  /**
   * The stable failure code.
   */
  code: ErrorCode;

  /**
   * What went wrong.
   */
  message: string;

  /**
   * What to do about it, when known.
   */
  hint?: string | undefined;

  /**
   * Whether retrying may help, when the failure says so itself.
   */
  retryable?: boolean;
};

/**
 * Splits a failure into code, message and remediation.
 */
const explain = (error: Error): Explained => {
  if (error instanceof GitError) {
    return { code: error.code, message: error.message, hint: gitHint(error) };
  }

  if (error instanceof ImageError) {
    return { code: error.code, message: error.message, hint: IMAGE_HINTS[error.code] };
  }

  if (error instanceof AuthError) {
    return { code: error.code, message: authMessage(error), hint: authHint(error) };
  }

  if (isCliError(error)) {
    const { code, message, hint, retryable } = error;
    return { code, message, hint, retryable };
  }

  return { code: error instanceof UsageError ? 'usage' : 'internal', message: error.message };
};

/**
 * Names the command that resolves a Git failure. Worktree failures keep the package wording alone.
 */
const gitHint = (error: GitError): string | undefined => {
  if (error.code === 'review-stale') {
    return REVIEW_AGAIN;
  }

  if (error.code !== 'landing-mode-mismatch') {
    return undefined;
  }

  const flag = error.mode === undefined || error.mode === 'fast-forward' ? '' : ` --${error.mode}`;
  return `Run abx diff${flag} to review the requested landing mode.`;
};

/**
 * Words an authentication failure with the CLI flag it concerns.
 */
const authMessage = (error: AuthError): string =>
  error.code === 'invalid-access' ? '--access requires masked, global or local.' : error.message;

/**
 * Names the status command for an agent whose authentication is unavailable.
 */
const authHint = (error: AuthError): string | undefined =>
  error.code === 'auth-unavailable' && error.agent !== undefined
    ? `Check abx auth status ${error.agent}.`
    : undefined;
