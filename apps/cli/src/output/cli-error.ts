import type { AuthErrorCode } from '@agent-box/auth';
import type { GitErrorCode } from '@agent-box/git';
import type { ImageErrorCode } from '@agent-box/images';

/**
 * The codes the CLI adds to those its packages report.
 */
type CliErrorCode =
  | 'usage'
  | 'no-box'
  | 'ambiguous-box'
  | 'box-exists'
  | 'box-running'
  | 'box-busy'
  | 'box-incomplete'
  | 'unlanded-commits'
  | 'machine-missing'
  | 'fixed-option'
  | 'agent-not-in-image'
  | 'not-git'
  | 'needs-terminal'
  | 'workspace-refused'
  | 'workspace-conflict'
  | 'layout-mismatch'
  | 'policy-mismatch'
  | 'lock-busy'
  | 'host-unsupported'
  | 'host-dependency-missing'
  | 'backend-unsupported'
  | 'backend-failed'
  | 'internal';

/**
 * Every stable failure code a caller can see in the JSON error envelope. Package codes pass through
 * verbatim, so a new package code fails type checking until it is described in `ENTRIES`.
 */
export type ErrorCode = GitErrorCode | ImageErrorCode | AuthErrorCode | CliErrorCode;

/**
 * What a failure code means and whether running the same command again may succeed.
 */
export type ErrorCodeInfo = {
  /**
   * The stable failure code.
   */
  code: ErrorCode;

  /**
   * What the failure means, in one sentence.
   */
  meaning: string;

  /**
   * Whether running the same command again may succeed.
   */
  retryable: boolean;
};

/**
 * Every failure code with its meaning and whether it is retryable, in reference order.
 */
const ENTRIES = [
  ['usage', 'Unknown command, option or argument, or a malformed value.', false],
  ['no-box', 'The named box does not exist.', false],
  ['ambiguous-box', 'No box was named and the workspace has more than one.', false],
  ['box-exists', 'A box with that name already exists.', false],
  ['box-running', 'The box is running; stop it first.', false],
  [
    'box-busy',
    'The box has active guest processes, or its login profile is in use by another box.',
    false,
  ],
  ['box-incomplete', 'The box was never fully created.', false],
  ['unlanded-commits', 'The box has commits that were never landed.', false],
  ['machine-missing', 'The VM behind the box is gone.', false],
  ['fixed-option', 'A creation option differs from the value the box was created with.', false],
  ['agent-not-in-image', 'The base image does not contain the agent.', false],
  ['not-git', 'The command needs a Git workspace.', false],
  ['needs-terminal', 'The command needs an interactive terminal.', false],
  ['workspace-refused', 'The workspace cannot be used for boxes.', false],
  ['workspace-conflict', 'The workspace identity conflicts with another checkout.', false],
  ['layout-mismatch', 'ABX_HOME has an unsupported layout.', false],
  [
    'policy-mismatch',
    'The VM does not match the network or mount policy recorded for the box.',
    false,
  ],
  ['lock-busy', 'Another abx process holds the lock; retry shortly.', true],
  [
    'host-unsupported',
    'Host policy refuses this operation on the current platform or as root.',
    false,
  ],
  [
    'host-dependency-missing',
    'A host dependency required by this command is missing or unusable.',
    false,
  ],
  ['backend-unsupported', 'The backend configuration could not be opened.', false],
  ['backend-failed', 'smolvm failed to carry out a request.', false],
  ['image-missing', 'No base image is installed.', false],
  ['image-invalid', 'The installed base image is damaged.', false],
  ['image-changed', 'The installed base image changed on disk.', false],
  ['review-stale', 'The reviewed changes or destination moved since abx diff.', false],
  ['landing-mode-mismatch', 'The review was prepared for another landing mode.', false],
  ['dirty-worktree', 'The destination checkout has uncommitted changes.', false],
  ['worktree-conflict', 'The landed files overlap local changes in the destination.', false],
  [
    'executable-paths-unconfirmed',
    'The changes touch host or CI executable paths that were not confirmed.',
    false,
  ],
  ['auth-unavailable', 'The selected agent authentication is unavailable.', false],
  ['invalid-access', 'The --access value is not supported.', false],
  ['internal', 'An unclassified failure.', false],
] as const satisfies ReadonlyArray<readonly [ErrorCode, string, boolean]>;

/**
 * Accepts only `never`, so `MissingErrorCodes` fails type checking when a code lacks an entry.
 */
type AssertNone<T extends never> = T;

/**
 * The codes missing from `ENTRIES`; always `never`.
 */
export type MissingErrorCodes = AssertNone<Exclude<ErrorCode, (typeof ENTRIES)[number][0]>>;

/**
 * The description of every failure code, in the order the agent reference lists them.
 */
export const ERROR_CODES: ReadonlyArray<ErrorCodeInfo> = ENTRIES.map(
  ([code, meaning, retryable]) => ({ code, meaning, retryable }),
);

/**
 * Whether running a command again may succeed after a failure with this code.
 */
export const isRetryable = (code: ErrorCode): boolean =>
  ERROR_CODES.some((entry) => entry.code === code && entry.retryable);

/**
 * Options for a classified CLI failure.
 */
export type CliErrorOptions = {
  /**
   * The underlying failure, kept on the error as its standard `cause`.
   */
  cause?: unknown;

  /**
   * Overrides the ordinary failure status when the command could not run.
   */
  exitCode?: number;

  /**
   * The command or step that resolves the failure. The text diagnostic appends it to the message.
   */
  hint?: string;

  /**
   * Whether repeating the command may succeed. Defaults to the code's entry in `ERROR_CODES`.
   */
  retryable?: boolean;
};

/**
 * A failure the CLI reports with a stable code. The message says what went wrong; the hint, when
 * present, says what to do about it.
 */
export class CliError extends Error {
  /**
   * Process exit status for failures that have a specific CLI contract.
   */
  readonly exitCode: number | undefined;

  /**
   * The stable failure code.
   */
  readonly code: ErrorCode;

  /**
   * What to do about the failure, when known.
   */
  readonly hint: string | undefined;

  /**
   * Whether running the same command again may succeed.
   */
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: CliErrorOptions = {}) {
    super(message, options);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = options.exitCode;
    this.hint = options.hint;
    this.retryable = options.retryable ?? isRetryable(code);
  }
}

/**
 * Whether a failure is a `CliError`, which already carries its stable code.
 */
export const isCliError = (error: unknown): error is CliError => error instanceof CliError;
