import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { probeClaudeConversation } from './claude-probe.ts';

const SESSION = '5ed96777-8294-47ca-83d8-036f78106afb';
const OTHER_SESSION = '2620e9be-c2a6-423f-ae73-a5584879c902';
const LARGE_MESSAGE = 'a'.repeat(128 * 1024);

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-guest-claude-probe-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('probeClaudeConversation', () => {
  it('returns 0 when user or assistant dialogue exists for the session', async () => {
    const userPath = join(directory, 'user.jsonl');
    writeJsonLines(userPath, [
      { type: 'metadata', content: LARGE_MESSAGE },
      { type: 'user', sessionId: SESSION, message: { content: LARGE_MESSAGE } },
    ]);
    expect(await probeClaudeConversation({ id: SESSION, path: userPath })).toBe(0);

    const assistantPath = join(directory, 'assistant.jsonl');
    writeJsonLines(assistantPath, [{ type: 'assistant', sessionId: SESSION }]);
    expect(await probeClaudeConversation({ id: SESSION, path: assistantPath })).toBe(0);
  });

  it('returns 1 when the transcript file does not exist', async () => {
    const missing = join(directory, 'missing.jsonl');
    expect(await probeClaudeConversation({ id: SESSION, path: missing })).toBe(1);
  });

  it('returns 3 when valid JSON lines contain no dialogue for the session', async () => {
    const reserved = join(directory, 'reserved.jsonl');
    writeJsonLines(reserved, [
      { type: 'queue-operation', sessionId: SESSION },
      { type: 'assistant', sessionId: OTHER_SESSION },
    ]);
    expect(await probeClaudeConversation({ id: SESSION, path: reserved })).toBe(3);

    const empty = join(directory, 'empty.jsonl');
    writeFileSync(empty, '\n  \n');
    expect(await probeClaudeConversation({ id: SESSION, path: empty })).toBe(3);
  });

  it('returns 2 for symlinks, directories, and malformed JSON lines', async () => {
    const real = join(directory, 'real.jsonl');
    const link = join(directory, 'linked.jsonl');
    writeJsonLines(real, [{ type: 'user', sessionId: SESSION }]);
    symlinkSync(real, link);
    expect(await probeClaudeConversation({ id: SESSION, path: link })).toBe(2);

    const nestedDir = join(directory, 'folder');
    mkdirSync(nestedDir);
    expect(await probeClaudeConversation({ id: SESSION, path: nestedDir })).toBe(2);

    const malformed = join(directory, 'malformed.jsonl');
    writeFileSync(malformed, '{"type":"metadata"}\nnot-json\n');
    expect(await probeClaudeConversation({ id: SESSION, path: malformed })).toBe(2);
  });
});

const writeJsonLines = (path: string, entries: ReadonlyArray<object>): void => {
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
};
