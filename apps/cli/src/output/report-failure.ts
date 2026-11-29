import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import { isOneShotLaunch } from '../commands/one-shot.ts';
import { EXIT_LAUNCH_FAILURE, exitStatus } from '../commands/usage-error.ts';
import { isTerminal as hasClientTerminal } from '../sessions/handoff.ts';
import { recordDiagnostic } from './diagnostics.ts';
import { classify, formatError } from './errors.ts';
import { failActivity } from './progress.ts';
import { diagnostic } from './terminal.ts';

/**
 * The file descriptor of standard error.
 */
const STDERR = 2;

/**
 * The option that asks a command for JSON output, and for a JSON error envelope on failure.
 */
const JSON_FLAG = '--json';

/**
 * The environment variable that asks for the JSON error envelope when set to 1.
 */
const JSON_ENVIRONMENT = 'ABX_JSON';

/**
 * The argument that ends host arguments; what follows belongs to the guest.
 */
const SEPARATOR = '--';

/**
 * What `reportFailure` needs from its surroundings. Tests replace the writer, the terminal checks
 * and the environment.
 */
export type FailureOptions = {
  /**
   * The raw command-line arguments, without the program name. They decide whether JSON was
   * requested and whether the command was a one-shot launch, even when parsing them failed.
   */
  argv: ReadonlyArray<string>;

  /**
   * Writes one diagnostic to stderr. Defaults to `console.error`.
   */
  stderr?: (text: string) => void;

  /**
   * Whether stderr is a terminal. Defaults to checking file descriptor 2.
   */
  isTerminal?: () => boolean;

  /**
   * Whether standard input and output are a terminal, which a launch needs to attach. Defaults to
   * the check `launchBox` uses.
   */
  hasTerminal?: () => boolean;

  /**
   * The process environment, read for `ABX_JSON`. Defaults to `process.env`.
   */
  env?: Readonly<Record<string, string | undefined>>;
};

/**
 * Reports the failure that ended a command on stderr and returns the exit status for it. It closes
 * any open step report first. When JSON was requested, the only line it writes is the error
 * envelope; otherwise it frames the message on a terminal and prefixes it with `abx: ` when stderr
 * is redirected. A failure of a one-shot launch exits with `EXIT_LAUNCH_FAILURE`.
 */
export const reportFailure = (error: unknown, options: FailureOptions): number => {
  const {
    argv,
    stderr = console.error,
    isTerminal = () => isatty(STDERR),
    hasTerminal = hasClientTerminal,
    env = process.env,
  } = options;
  failActivity();
  if (wantsJson(argv, env)) {
    stderr(errorEnvelope(error));
  } else {
    const message = formatError(error);
    const plain = `abx: ${message}`;
    stderr(isTerminal() ? diagnostic('Error', message, plain) : plain);
  }

  const status = isOneShotLaunch(argv, hasTerminal) ? EXIT_LAUNCH_FAILURE : exitStatus(error);
  recordDiagnostic({ event: 'failed', code: classify(error).code, status }, error);
  return status;
};

/**
 * The one-line JSON error envelope. Message and hint are escaped like the text diagnostic, so
 * guest-derived text cannot carry terminal controls that JSON leaves alone, such as C1 or bidi
 * characters.
 */
const errorEnvelope = (error: unknown): string => {
  const classified = classify(error);
  const hint = classified.hint === null ? null : escapeOutput(classified.hint);
  return JSON.stringify({
    error: { ...classified, message: escapeOutput(classified.message), hint },
  });
};

/**
 * Whether the caller asked for JSON: `--json` among the host arguments, which end at `--`, or
 * `ABX_JSON=1`. The raw scan also covers arguments the parser rejected.
 */
const wantsJson = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): boolean => {
  if (env[JSON_ENVIRONMENT] === '1') {
    return true;
  }

  const separator = argv.indexOf(SEPARATOR);
  const host = separator < 0 ? argv : argv.slice(0, separator);
  return host.includes(JSON_FLAG);
};
