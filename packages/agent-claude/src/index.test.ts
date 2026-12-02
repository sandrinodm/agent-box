import { GUEST_HOME } from '@agent-box/agent-api';
import { GUEST_CLI_PATH, guestCommand } from '@agent-box/guest';
import { runGuestCommand } from '@agent-box/guest/testing';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { claude } from './index.ts';

const SESSION = '5ed96777-8294-47ca-83d8-036f78106afb';
const OTHER_SESSION = '2620e9be-c2a6-423f-ae73-a5584879c902';
const LARGE_MESSAGE = 'a'.repeat(128 * 1024);

describe('Claude authentication', () => {
  it('binds a setup-token subscription token to the Anthropic API as the default mode', () => {
    const token = claude.authModes.find((mode) => mode.mode === 'oauth-token');
    expect(claude.defaultAuthMode).toBe('oauth-token');
    expect(claude.authModes[0]).toBe(token);
    expect(token).toMatchObject({
      kind: 'credential',
      provider: 'anthropic',
      credential: {
        name: 'anthropic-oauth',
        env: 'CLAUDE_CODE_OAUTH_TOKEN',
        host: 'api.anthropic.com',
      },
    });
  });

  it('offers claude.ai connectors only to the in-guest login', () => {
    expect(claude.connectors).toMatchObject({
      modes: ['login'],
      hosts: ['mcp-proxy.anthropic.com'],
      disabledEnvironment: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    });
  });

  it('describes native sign-in with only its vendor egress', () => {
    const native = claude.authModes.find((mode) => mode.mode === 'login');
    expect(native).toMatchObject({
      kind: 'native-login',
      hosts: ['api.anthropic.com', 'claude.ai', 'claude.com', 'platform.claude.com'],
    });
  });
});

describe('Claude API-key probe', () => {
  const probe = claude.authModes.find((mode) => mode.mode === 'api-key');
  const success = (lines: ReadonlyArray<object>): boolean | undefined =>
    probe?.kind === 'credential'
      ? probe.probe?.success(lines.map((line) => JSON.stringify(line)).join('\n'))
      : undefined;
  const streamed = { type: 'stream_event', event: { type: 'message_start' } };
  const result = { type: 'result', subtype: 'success', is_error: false, result: 'ABX_AUTH_OK' };

  it('requires streamed events before a successful result with the exact reply', () => {
    expect(success([{ type: 'system' }, streamed, result])).toBe(true);
    expect(success([result])).toBe(false);
    expect(success([streamed])).toBe(false);
    expect(success([streamed, { ...result, result: 'something else' }])).toBe(false);
    expect(success([streamed, { ...result, subtype: 'error_max_turns' }])).toBe(false);
    expect(success([streamed, { ...result, is_error: true }])).toBe(false);
  });

  it('rejects undecodable output', () => {
    const check = probe?.kind === 'credential' ? probe.probe?.success : undefined;
    expect(check?.('')).toBe(false);
    expect(check?.('ABX_AUTH_OK')).toBe(false);
    expect(check?.(JSON.stringify(streamed) + '\nnot json\n' + JSON.stringify(result))).toBe(false);
    expect(check?.(JSON.stringify([streamed]) + '\n' + JSON.stringify(result))).toBe(false);
  });

  it('streams one tool-free turn without user settings or session persistence', () => {
    const args = probe?.kind === 'credential' ? probe.probe?.args : undefined;
    expect(args).toEqual(
      expect.arrayContaining(['--bare', '--no-session-persistence', '--strict-mcp-config']),
    );
    expect(args?.at(-1)).toBe('Reply with exactly ABX_AUTH_OK');
  });
});

describe('Claude OAuth-token probe', () => {
  const api = claude.authModes.find((mode) => mode.mode === 'api-key');
  const token = claude.authModes.find((mode) => mode.mode === 'oauth-token');
  const apiProbe = api?.kind === 'credential' ? api.probe : undefined;
  const tokenProbe = token?.kind === 'credential' ? token.probe : undefined;

  it('runs the API-key turn without --bare, which ignores CLAUDE_CODE_OAUTH_TOKEN', () => {
    expect(tokenProbe?.args).not.toContain('--bare');
    expect(apiProbe?.args).toEqual(['--bare', ...(tokenProbe?.args ?? [])]);
    expect(tokenProbe?.environment).toEqual(apiProbe?.environment);
  });

  it('keeps user settings and MCP servers out of the turn', () => {
    expect(tokenProbe?.args).toEqual(
      expect.arrayContaining(['--setting-sources', '--strict-mcp-config', '--tools']),
    );
  });
});

describe('Claude transcript probe', () => {
  it('builds a bounded guest CLI command targeting the work transcript', () => {
    expect(claude.conversationProbe?.(SESSION)).toEqual([
      'timeout',
      '--kill-after=1s',
      '5s',
      'node',
      '--max-old-space-size=64',
      GUEST_CLI_PATH,
      'claude-probe',
      JSON.stringify({
        id: SESSION,
        path: GUEST_HOME + '/.claude/projects/-work/' + SESSION + '.jsonl',
      }),
    ]);
  });

  it('recognizes an exact conversation with long metadata and a long first message', () => {
    const status = withTranscript([
      { type: 'metadata', content: LARGE_MESSAGE },
      { type: 'user', sessionId: SESSION, message: { content: LARGE_MESSAGE } },
    ]);
    expect(status).toBe(0);
  });

  it('distinguishes absent transcripts and transcripts without dialogue for the ID', () => {
    const missing = withTranscript(undefined);
    expect(missing).toBe(1);

    const reserved = withTranscript([
      { type: 'queue-operation', sessionId: SESSION },
      { type: 'assistant', sessionId: OTHER_SESSION, message: { content: 'Other conversation' } },
    ]);
    expect(reserved).toBe(3);
  });

  it('refuses to follow a transcript symlink', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'abx-transcript-test-'));
    try {
      const transcript = join(temporary, 'conversation.jsonl');
      const link = join(temporary, 'linked.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: SESSION }));
      symlinkSync(transcript, link);
      expect(probe(link)).toBe(2);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});

const withTranscript = (entries: Array<object> | undefined): number | null => {
  const temporary = mkdtempSync(join(tmpdir(), 'abx-transcript-test-'));
  try {
    const transcript = join(temporary, 'conversation.jsonl');
    if (entries !== undefined) {
      writeFileSync(transcript, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    }

    return probe(transcript);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};

const probe = (path: string): number | null => {
  return runGuestCommand(guestCommand('claude-probe', { id: SESSION, path }, { timeout: '5s' }))
    .status;
};
