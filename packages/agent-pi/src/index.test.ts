import { bindsCredential } from '@agent-box/agent-api';
import { describe, expect, it } from 'vite-plus/test';

import { pi } from './index.ts';

const modes = pi.authModes.filter(bindsCredential);

describe('Pi authentication', () => {
  it('starts each mode with its selected provider and preserves separate guest state', () => {
    const openai = modes.find((mode) => mode.provider === 'openai' && mode.mode === 'api-key');
    const chatgpt = modes.find((mode) => mode.mode === 'chatgpt');
    expect(openai?.guestArgs?.slice(0, 3)).toEqual(['--provider', 'openai', '--model']);
    expect(chatgpt?.guestArgs?.slice(0, 3)).toEqual(['--provider', 'openai', '--model']);
    expect(openai?.environment?.PI_CODING_AGENT_DIR).not.toBe(
      chatgpt?.environment?.PI_CODING_AGENT_DIR,
    );
    expect(chatgpt).toMatchObject({ kind: 'host-login', client: { agent: 'pi' } });
    expect(openai?.prepareGuest?.at(-1)).toContain('https://api.openai.com/v1/');
    expect(chatgpt?.prepareGuest?.at(-1)).toContain('"https://api.openai.com/v1"');
  });

  it('requires a completed assistant message for a streaming receipt', () => {
    const mode = modes.find((entry) => entry.provider === 'anthropic');
    const message = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'ABX_AUTH_OK' }],
    };
    expect(mode?.probe?.success(output(message))).toBe(true);
    const failure = { ...message, stopReason: 'error' };
    expect(mode?.probe?.success(output(failure))).toBe(false);
    expect(mode?.probe?.success(output(message, true))).toBe(false);
    expect(mode?.probe?.success(JSON.stringify({ type: 'message_end', message }))).toBe(false);
  });
});

type AssistantMessage = {
  readonly role: string;
  readonly stopReason: string;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
};

const output = (message: AssistantMessage, aborted = false): string =>
  [
    JSON.stringify({ type: 'agent_end', messages: [message] }),
    JSON.stringify({ type: 'agent_settled', aborted }),
  ].join('\n');
