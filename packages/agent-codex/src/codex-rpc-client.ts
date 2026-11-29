import { asRecord, parseJson } from '@agent-box/agent-api';
import { spawn } from 'node:child_process';

/**
 * Maximum wall-clock time allowed for the Codex app-server handshake before killing the child.
 */
const HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * Maximum total stdout bytes accepted from the Codex app-server before aborting the handshake.
 */
const MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * JSON-RPC request identifier for the initial `initialize` call.
 */
const INITIALIZE_ID = 1;

/**
 * JSON-RPC request identifier for the `getAuthStatus` call.
 */
const AUTH_STATUS_ID = 2;

/**
 * Arguments passed to the pinned Codex binary to start its stdio JSON-RPC app-server.
 */
const APP_SERVER_ARGS = [
  '-c',
  'cli_auth_credentials_store="file"',
  'app-server',
  '--listen',
  'stdio://',
] as const;

/**
 * Output callbacks for completing or failing a Codex token handshake.
 */
export type CodexTokenIo = {
  /**
   * Writes the serialized JSON auth status result on success.
   */
  readonly writeOutput: (output: string) => void;

  /**
   * Signals that the handshake failed due to timeout, protocol error, or child exit.
   */
  readonly fail: () => void;
};

/**
 * Mutable per-run handshake progress and timeout handle.
 */
type HandshakeState = {
  /**
   * Incomplete trailing stdout line waiting for the next newline.
   */
  pending: string;

  /**
   * Cumulative UTF-8 byte length received from child stdout.
   */
  bytes: number;

  /**
   * Whether the handshake has already succeeded or failed.
   */
  settled: boolean;

  /**
   * Active handshake timeout timer, if scheduled.
   */
  deadline: ReturnType<typeof setTimeout> | undefined;
};

/**
 * Minimal JSON-RPC response fields inspected during the Codex token handshake.
 */
type RpcMessage = {
  /**
   * Request identifier matched against the initialize and auth status requests.
   */
  readonly id: unknown;

  /**
   * Response payload returned by the Codex app-server.
   */
  readonly result: unknown;
};

/**
 * Runs the stdio JSON-RPC handshake against the pinned Codex app-server and writes the serialized
 * auth status result, or calls `io.fail` on timeout, protocol error, or process failure.
 */
export const runCodexTokenHandshake = (
  binary: string,
  refresh: boolean,
  io: CodexTokenIo,
): void => {
  const child = spawn(binary, [...APP_SERVER_ARGS], {
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  });
  const state: HandshakeState = { pending: '', bytes: 0, settled: false, deadline: undefined };

  /**
   * Settles the handshake once, terminates the child process group, and notifies `io`.
   */
  const finish = (response?: unknown): void => {
    if (state.settled) {
      return;
    }

    state.settled = true;
    if (state.deadline !== undefined) {
      clearTimeout(state.deadline);
    }

    killProcessGroup(child.pid);
    if (response === undefined) {
      io.fail();
    } else {
      io.writeOutput(JSON.stringify(response));
    }
  };

  /**
   * Writes one newline-delimited JSON-RPC message to the child's stdin.
   */
  const send = (message: unknown): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  state.deadline = setTimeout(() => finish(), HANDSHAKE_TIMEOUT_MS);
  child.on('error', () => finish());
  child.stdin.on('error', () => finish());
  child.on('close', () => finish());
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string | Buffer) => {
    if (state.settled) {
      return;
    }

    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    state.bytes += Buffer.byteLength(text);
    if (state.bytes > MAX_RESPONSE_BYTES) {
      finish();
      return;
    }

    const lines = (state.pending + text).split('\n');
    state.pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!handleRpcLine(line, refresh, send, finish)) {
        return;
      }
    }
  });

  send({
    id: INITIALIZE_ID,
    method: 'initialize',
    params: { clientInfo: { name: 'agent-box', version: '1' } },
  });
};

/**
 * Forcefully terminates the detached Codex app-server process group when a PID exists.
 */
const killProcessGroup = (pid: number | undefined): void => {
  if (pid === undefined) {
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The child process group may already have exited.
  }
};

/**
 * Parses one newline-delimited JSON-RPC object line, returning undefined on malformed input.
 */
const parseRpcMessage = (line: string): RpcMessage | undefined => {
  try {
    const record = asRecord(parseJson(line));
    return record === undefined ? undefined : { id: record.id, result: record.result };
  } catch {
    return undefined;
  }
};

/**
 * Advances the initialize -> getAuthStatus handshake for one stdout line. Returns false once the
 * handshake has settled.
 */
const handleRpcLine = (
  line: string,
  refresh: boolean,
  send: (message: unknown) => void,
  finish: (response?: unknown) => void,
): boolean => {
  const message = parseRpcMessage(line);
  if (message === undefined) {
    finish();
    return false;
  }

  if (message.id === INITIALIZE_ID) {
    if (!message.result) {
      finish();
      return false;
    }

    send({ method: 'initialized' });
    send({
      id: AUTH_STATUS_ID,
      method: 'getAuthStatus',
      params: { includeToken: true, refreshToken: refresh },
    });
    return true;
  }

  if (message.id === AUTH_STATUS_ID) {
    finish(message.result);
    return false;
  }

  return true;
};
