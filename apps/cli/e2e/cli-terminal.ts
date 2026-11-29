import { decodeJson, isRecord } from '@agent-box/agent-api';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Maximum milliseconds `waitFor` and `waitForMatch` wait before failing with a timeout error.
 */
const PTY_TIMEOUT_MS = 12_000;

/**
 * Delay in milliseconds between consecutive polls of the captured PTY transcript.
 */
const POLL_INTERVAL_MS = 20;

/**
 * Host Python 3 interpreter used to spawn the PTY bridge subprocess.
 */
const PYTHON = '/usr/bin/python3';

/**
 * Absolute path to the Python script that owns the PTY master descriptor and streams JSON lines.
 */
const BRIDGE = join(import.meta.dirname, 'pty-bridge.py');

/**
 * Controls for sending input, window-size updates, or EOF to an active PTY session.
 */
type PtyControl = {
  /**
   * Encodes UTF-8 text as base64 and writes it to the PTY master descriptor.
   */
  write: (data: string) => void;

  /**
   * Updates the PTY window dimensions via `TIOCSWINSZ`.
   */
  resize: (cols: number, rows: number) => void;

  /**
   * Terminates the child with `SIGKILL` and closes the bridge stdin pipe.
   */
  close: () => void;
};

/**
 * Lifecycle handle for the child process running inside the PTY bridge.
 */
type PtyProcess = {
  /**
   * Child process ID reported by the bridge after `pty.fork()`, or `0` until received.
   */
  readonly pid: number;

  /**
   * Child exit status (`128 + signal` when terminated by a signal), or `null` while running.
   */
  readonly exitCode: number | null;

  /**
   * Resolves with the child exit status once the bridge reports exit or closes.
   */
  readonly exited: Promise<number>;

  /**
   * Sends the given POSIX signal (defaulting to `SIGKILL`) to the child if it is still running.
   */
  kill: (signal?: NodeJS.Signals) => void;
};

/**
 * Handle to a CLI process running under a pseudo-terminal, exposing I/O controls and transcript
 * waiters.
 */
export type TerminalSession = {
  /**
   * Terminal input, resize, and close controls for the PTY master side.
   */
  terminal: PtyControl;

  /**
   * Child PID, exit status, exit promise, and signal control.
   */
  process: PtyProcess;

  /**
   * Returns all UTF-8 output decoded from the PTY so far.
   */
  output: () => string;

  /**
   * Waits until `marker` appears in the captured transcript at or after byte/char offset `from`.
   */
  waitFor: (marker: string, from?: number) => Promise<void>;

  /**
   * Waits for a complete matching record, failing on timeout or early child exit.
   */
  waitForMatch: (pattern: RegExp) => Promise<RegExpMatchArray>;

  /**
   * Kills the child process if still running and closes the bridge stdin pipe.
   */
  close: () => void;
};

/**
 * JSON-line message emitted by `pty-bridge.py` on stdout.
 */
type BridgeEvent =
  | {
      /**
       * Discriminator for the initial child PID event.
       */
      type: 'pid';

      /**
       * Forked child process identifier.
       */
      pid: number;
    }
  | {
      /**
       * Discriminator for a PTY output chunk event.
       */
      type: 'data';

      /**
       * Base64-encoded bytes read from the PTY master descriptor.
       */
      data: string;
    }
  | {
      /**
       * Discriminator for the final child exit event.
       */
      type: 'exit';

      /**
       * Decoded child exit status or `128 + signal`.
       */
      code: number;
    };

/**
 * JSON-line command accepted by `pty-bridge.py` on stdin.
 */
type BridgeCommand =
  | {
      /**
       * Executable path and arguments passed to `os.execve` in the PTY child.
       */
      argv: Array<string>;

      /**
       * Working directory entered by the child before `execve`.
       */
      cwd: string;

      /**
       * Sanitized environment mapping passed to the child.
       */
      env: Record<string, string>;

      /**
       * Initial PTY width in columns.
       */
      cols: number;

      /**
       * Initial PTY height in rows.
       */
      rows: number;
    }
  | {
      /**
       * Discriminator for writing bytes to the PTY master.
       */
      type: 'write';

      /**
       * Base64-encoded bytes to write.
       */
      data: string;
    }
  | {
      /**
       * Discriminator for updating PTY window dimensions.
       */
      type: 'resize';

      /**
       * New PTY width in columns.
       */
      cols: number;

      /**
       * New PTY height in rows.
       */
      rows: number;
    }
  | {
      /**
       * Discriminator for signaling the child process.
       */
      type: 'kill';

      /**
       * POSIX signal name forwarded to `os.kill`.
       */
      signal: NodeJS.Signals;
    };

/**
 * Parameters for polling the captured PTY transcript until a predicate succeeds.
 */
type PollRequest<T> = {
  /**
   * Attempts to extract the expected value from the current transcript, returning `null` if not yet
   * present.
   */
  read: () => T | null;

  /**
   * Reports whether the child process has already exited.
   */
  isExited: () => boolean;

  /**
   * Returns the full transcript captured so far for timeout diagnostics.
   */
  getCaptured: () => string;

  /**
   * Human-readable description of the expected output included in timeout errors.
   */
  description: string;
};

/**
 * Copies defined environment entries into a plain string dictionary for `spawn` and the bridge.
 */
const cleanEnvironment = (env: Record<string, string | undefined>) => {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }

  return clean;
};

/**
 * Decodes and validates a single JSON line emitted by `pty-bridge.py`, throwing on malformed
 * events.
 */
const parseBridgeEvent = (line: string): BridgeEvent => {
  const value = decodeJson(line);
  if (!isRecord(value)) {
    throw new Error(`Unexpected PTY bridge event: ${line}`);
  }

  if (value.type === 'pid' && typeof value.pid === 'number') {
    return { type: 'pid', pid: value.pid };
  }

  if (value.type === 'data' && typeof value.data === 'string') {
    return { type: 'data', data: value.data };
  }

  if (value.type === 'exit' && typeof value.code === 'number') {
    return { type: 'exit', code: value.code };
  }

  throw new Error(`Unexpected PTY bridge event: ${line}`);
};

/**
 * Polls the PTY transcript until a read completes, throwing on timeout or early child exit.
 */
const pollTranscript = async <T>(
  request: PollRequest<T>,
  deadline = Date.now() + PTY_TIMEOUT_MS,
): Promise<T> => {
  const result = request.read();
  if (result !== null) {
    return result;
  }

  if (Date.now() > deadline || request.isExited()) {
    throw new Error(
      `Missing terminal output ${request.description} in ${JSON.stringify(request.getCaptured())}`,
    );
  }

  await delay(POLL_INTERVAL_MS);
  return pollTranscript(request, deadline);
};

/**
 * Attaches a UTF-8 JSON-line reader to the PTY bridge stdout stream and dispatches parsed events.
 */
const observeBridgeOutput = (
  stream: NodeJS.ReadableStream,
  onEvent: (event: BridgeEvent) => void,
): void => {
  let stdoutBuffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.length > 0) {
        onEvent(parseBridgeEvent(line));
      }

      newline = stdoutBuffer.indexOf('\n');
    }
  });
};

/**
 * Opens the compiled CLI on a pseudo-terminal with an isolated host environment.
 */
export const openCliTerminal = (
  argv: Array<string>,
  cwd: string,
  env: Record<string, string | undefined>,
): TerminalSession => {
  let captured = '';
  let childPid = 0;
  let exitCode: number | null = null;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const cleanEnv = cleanEnvironment(env);
  const bridge = spawn(PYTHON, [BRIDGE], {
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  const decoder = new TextDecoder();
  observeBridgeOutput(bridge.stdout, (event) => {
    if (event.type === 'pid') {
      childPid = event.pid;
    } else if (event.type === 'data') {
      captured += decoder.decode(Buffer.from(event.data, 'base64'), { stream: true });
    } else {
      captured += decoder.decode();
      exitCode = event.code;
      resolveExit(event.code);
    }
  });

  bridge.on('close', (code) => {
    if (exitCode === null) {
      exitCode = code ?? 1;
      resolveExit(exitCode);
    }
  });

  /**
   * Writes one JSON-line control message to the PTY bridge when stdin is still open.
   */
  const send = (command: BridgeCommand): void => {
    if (!bridge.stdin.destroyed && bridge.stdin.writable) {
      bridge.stdin.write(JSON.stringify(command) + '\n');
    }
  };
  send({ argv, cwd, env: cleanEnv, cols: 80, rows: 24 });

  /**
   * Requests the bridge to signal the child process if it has not yet exited.
   */
  const killChild = (signal: NodeJS.Signals = 'SIGKILL'): void => {
    if (exitCode === null) {
      send({ type: 'kill', signal });
    }
  };

  bridge.stdin.on('error', () => {
    // The child can exit before a queued write or close reaches the bridge.
  });

  /**
   * Terminates the child with `SIGKILL` and ends the bridge stdin stream.
   */
  const close = (): void => {
    killChild('SIGKILL');
    if (!bridge.stdin.destroyed) {
      bridge.stdin.end();
    }
  };
  return {
    terminal: {
      write: (data) => {
        send({ type: 'write', data: Buffer.from(data, 'utf8').toString('base64') });
      },
      resize: (cols, rows) => {
        send({ type: 'resize', cols, rows });
      },
      close,
    },
    process: {
      get pid() {
        return childPid;
      },
      get exitCode() {
        return exitCode;
      },
      exited,
      kill: killChild,
    },
    output: () => captured,
    waitFor: async (marker, from = 0) => {
      await pollTranscript({
        read: () => (captured.includes(marker, from) ? true : null),
        isExited: () => exitCode !== null,
        getCaptured: () => captured,
        description: JSON.stringify(marker),
      });
    },
    waitForMatch: (pattern) =>
      pollTranscript({
        read: () => captured.match(pattern),
        isExited: () => exitCode !== null,
        getCaptured: () => captured,
        description: String(pattern),
      }),
    close,
  };
};
