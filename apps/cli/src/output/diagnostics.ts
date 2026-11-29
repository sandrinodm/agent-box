import type { AgentName } from '@agent-box/agent-api';
import type { MachineStatus, Smolvm, Vm } from '@agent-box/smolvm';

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import type { ErrorCode } from './cli-error.ts';

import {
  GROUP_OR_OTHER_ACCESS,
  makePrivateDirectory,
  PRIVATE_FILE_MODE,
} from '../private-files.ts';

/**
 * Milliseconds between consecutive UTC midnights.
 */
const DAY_MS = 86_400_000;

/**
 * Number of UTC dates retained, including the current day.
 */
const RETENTION_DAYS = 7;

/**
 * Length of the YYYY-MM-DD prefix in an ISO timestamp.
 */
const DATE_LENGTH = 10;

/**
 * Only these daily log files are eligible for pruning.
 */
const LOG_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/u;

/**
 * Bounds the startup history before the first command initializes the home.
 */
const MAX_PENDING = 32;

/**
 * Maximum application call sites recorded per failure, starting at the throw site.
 */
const MAX_FRAMES = 6;

/**
 * Common host failures whose system codes are safe to retain even when their messages contain paths
 * or arguments.
 */
const SYSTEM_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'ECHILD',
  'EEXIST',
  'EINTR',
  'EINVAL',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENFILE',
  'ENOBUFS',
  'ENOENT',
  'ENOEXEC',
  'ENOMEM',
  'ENOSPC',
  'ENOTDIR',
  'ENOTEMPTY',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ETIMEDOUT',
  'EXDEV',
]);

/**
 * Only retain repository-relative source locations from runtime stack frames.
 */
const SOURCE_FRAME =
  /^ +at .*[/(]((?:apps\/cli|packages\/[a-z-]+)\/src\/[a-z0-9/-]+\.ts:\d+:\d+)\)?$/u;

/**
 * Concurrent writers append independently. A link or named pipe must never redirect or stall a
 * command.
 */
const APPEND_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

/**
 * The backend version check and the host API calls used by the CLI.
 */
export type BackendOperation = 'probe' | keyof Smolvm | keyof Vm;

/**
 * A public outcome of a backend operation. Only normalized states, exit codes and counts belong
 * here.
 */
export type BackendOutcome =
  | { exitCode: number }
  | { machineCount: number }
  | { machineState: MachineStatus['state'] | 'missing' }
  | {
      probe:
        | 'supported'
        | 'invalid-configuration'
        | 'binary-unavailable'
        | 'version-unreadable'
        | 'version-mismatch';
    };

/**
 * Only host-generated labels and metadata belong here. Error messages, arguments and subprocess
 * output can contain credentials or prompts.
 */
type DiagnosticEvent =
  | { event: 'start'; version: string; platform: string; arch: string }
  | { event: 'command'; command: string }
  | { event: 'options'; flags: Array<string> }
  | { event: 'usage-rejected'; reason: 'unknown-command' | 'unknown-global-option' }
  | { event: 'step'; label: string }
  | { event: 'step-failed' }
  | { event: 'dependency-missing'; dependency: string }
  | { event: 'backend-start'; operation: BackendOperation }
  | {
      event: 'backend-finish';
      operation: BackendOperation;
      durationMs: number;
      outcome?: BackendOutcome | undefined;
    }
  | {
      event: 'backend-failed';
      operation: BackendOperation;
      durationMs: number;
      exitCode?: number | undefined;
    }
  | { event: 'launch-request'; program: AgentName | 'shell'; interactive: boolean; root: boolean }
  | {
      event: 'box-selected';
      box: string;
      workspace: 'git' | 'scratch';
      exists: boolean;
      allowCreate: boolean;
    }
  | {
      event: 'readiness';
      image: 'installed' | 'missing' | 'damaged';
      missingRequirements: Array<string>;
      workspace: 'git' | 'scratch' | 'unavailable';
    }
  | { event: 'renewal-retry'; code: ErrorCode }
  | {
      event: 'renewal-worker';
      boxId: string;
      state:
        | 'requested'
        | 'watching'
        | 'target-gone'
        | 'lock-unavailable'
        | 'sleep-interrupted'
        | 'inactive'
        | 'spawn-failed';
    }
  | { event: 'box-failed'; box: string; code: ErrorCode }
  | { event: 'guest-launch'; interactive: boolean }
  | { event: 'failed'; code: ErrorCode; status: number }
  | { event: 'exit'; status: number };

/**
 * State shared by the events of one native invocation, including nested wizard commands.
 */
type Session = {
  /**
   * Resolves and validates the current home without creating it.
   */
  existingHome: () => string | undefined;

  /**
   * Groups interleaved records from concurrent commands in the same file.
   */
  runId: string;

  /**
   * Serialized startup records waiting for a command to create its home.
   */
  pending: Array<string>;

  /**
   * UTC date through which this process last checked retention.
   */
  lastPruned: string;
};

let session: Session | undefined;

/**
 * Starts the host diagnostic log. A command may initialize the home after its first events.
 */
export const startDiagnostics = (existingHome: Session['existingHome'], version: string): void => {
  try {
    session = { existingHome, runId: randomUUID(), pending: [], lastPruned: '' };
    recordDiagnostic({ event: 'start', version, platform: process.platform, arch: process.arch });
  } catch {
    session = undefined;
  }
};

/**
 * Appends one JSON line. A missing or unusable log destination must never fail a command.
 */
export const recordDiagnostic = (event: DiagnosticEvent, error?: unknown): void => {
  if (session === undefined) {
    return;
  }

  try {
    const now = new Date();
    const timestamp = now.toISOString();
    const frames = error instanceof Error ? sourceFrames(error) : undefined;
    const systemCode = error instanceof Error ? systemErrorCode(error) : undefined;
    const line =
      JSON.stringify({ timestamp, runId: session.runId, ...event, systemCode, frames }) + '\n';
    const home = session.existingHome();
    if (home === undefined) {
      if (session.pending.length < MAX_PENDING) {
        session.pending.push(line);
      }

      return;
    }

    const directory = join(home, 'logs');
    makePrivateDirectory(directory);
    const day = timestamp.slice(0, DATE_LENGTH);
    appendLog(join(directory, day + '.jsonl'), session.pending.join('') + line);
    session.pending = [];
    if (session.lastPruned !== day) {
      pruneLogs(directory, now);
      session.lastPruned = day;
    }
  } catch {
    // Diagnostics are best effort, including on a full disk or a refused home.
  }
};

/**
 * Check the opened descriptor before appending, including when another invocation created it.
 */
const appendLog = (path: string, content: string): void => {
  const descriptor = openSync(path, APPEND_FLAGS, PRIVATE_FILE_MODE);
  try {
    const stat = fstatSync(descriptor);
    const privateOwner =
      stat.uid === process.getuid?.() && (stat.mode & GROUP_OR_OTHER_ACCESS) === 0;
    if (privateOwner && stat.isFile() && stat.nlink === 1) {
      writeFileSync(descriptor, content);
    }
  } finally {
    closeSync(descriptor);
  }
};

/**
 * Keeps today and the preceding six UTC dates. Unrelated files in the directory are left alone.
 */
const pruneLogs = (directory: string, now: Date): void => {
  const oldest = new Date(now.getTime() - (RETENTION_DAYS - 1) * DAY_MS);
  const firstName = oldest.toISOString().slice(0, DATE_LENGTH) + '.jsonl';
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && LOG_NAME.test(entry.name) && entry.name < firstName) {
      rmSync(join(directory, entry.name), { force: true });
    }
  }
};

/**
 * Skips the entire message, including any lines of subprocess output that resemble stack frames.
 */
const sourceFrames = (error: Error): Array<string> => {
  const stack = error.stack ?? '';
  const header = stack.indexOf(error.message);
  if (header < 0) {
    return [];
  }

  const frames = stack.slice(header + error.message.length).split('\n');
  return frames
    .flatMap((line) => {
      const source = SOURCE_FRAME.exec(line)?.[1];
      return source === undefined ? [] : [source];
    })
    .slice(0, MAX_FRAMES);
};

/**
 * Checks the failure and its immediate cause for a known OS error such as a timeout or full disk.
 */
const systemErrorCode = (error: Error): string | undefined => {
  for (const candidate of [error, error.cause]) {
    if (!(candidate instanceof Error) || !('code' in candidate)) {
      continue;
    }

    const { code } = candidate;
    if (typeof code === 'string' && SYSTEM_CODES.has(code)) {
      return code;
    }
  }

  return undefined;
};
