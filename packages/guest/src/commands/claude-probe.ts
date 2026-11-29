import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  openSync,
} from 'node:fs';
import { createInterface } from 'node:readline';

import type { ClaudeProbePayload } from '../types.ts';

import { isErrnoCode } from '../files.ts';
import { isRecord, parseJson } from '../json.ts';

/**
 * Exit status returned when the transcript contains user or assistant dialogue for the target
 * session.
 */
const EXIT_FOUND = 0;

/**
 * Exit status returned when the transcript file does not exist (`ENOENT`).
 */
const EXIT_MISSING = 1;

/**
 * Exit status returned when the transcript path is a symlink, non-regular file, unreadable, or
 * contains malformed JSON.
 */
const EXIT_ERROR = 2;

/**
 * Exit status returned when the transcript parses cleanly as JSONL but has no dialogue entries for
 * the target session.
 */
const EXIT_NO_DIALOGUE = 3;

/**
 * Probes a Claude JSONL transcript file without following symlinks and returns a status code: `0`
 * when user or assistant dialogue exists for `payload.id`, `1` when the transcript is absent, `2`
 * when the path is a symlink, non-file, malformed JSON, or unreadable, and `3` when the file
 * contains valid JSON lines without dialogue for `payload.id`. Never rejects.
 */
export const probeClaudeConversation = async (payload: ClaudeProbePayload): Promise<number> => {
  let fd: number;
  try {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
    fd = openSync(payload.path, flags);
  } catch (error) {
    return isErrnoCode(error, 'ENOENT') ? EXIT_MISSING : EXIT_ERROR;
  }

  if (!isRegularFile(fd)) {
    closeSync(fd);
    return EXIT_ERROR;
  }

  const input = createReadStream(payload.path, { fd });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line.trim().length === 0) {
        continue;
      }

      const outcome = classifyLine(line, payload.id);
      if (outcome === 'invalid') {
        return EXIT_ERROR;
      }

      if (outcome === 'match') {
        return EXIT_FOUND;
      }
    }

    return EXIT_NO_DIALOGUE;
  } catch {
    return EXIT_ERROR;
  } finally {
    input.destroy();
  }
};

/**
 * Reports whether an already-opened file descriptor refers to a regular file, returning `false` if
 * `fstatSync` fails.
 */
const isRegularFile = (fd: number): boolean => {
  try {
    return fstatSync(fd).isFile();
  } catch {
    return false;
  }
};

/**
 * Parses one non-empty JSONL transcript line and classifies it as `'match'` (user or assistant
 * entry for `sessionId`), `'other'` (valid JSON that is not matching dialogue), or `'invalid'`
 * (malformed JSON).
 */
const classifyLine = (line: string, sessionId: string): 'match' | 'other' | 'invalid' => {
  let entry: unknown;
  try {
    entry = parseJson(line);
  } catch {
    return 'invalid';
  }

  if (
    isRecord(entry) &&
    entry.sessionId === sessionId &&
    (entry.type === 'user' || entry.type === 'assistant')
  ) {
    return 'match';
  }

  return 'other';
};
