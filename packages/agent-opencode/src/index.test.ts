import { bindsCredential } from '@agent-box/agent-api';
import { describe, expect, it } from 'vite-plus/test';

import { CHATGPT_DATA_DIRECTORY } from './guest-auth.ts';
import { opencode } from './index.ts';

const modes = opencode.authModes.filter(bindsCredential);

describe('OpenCode authentication', () => {
  it('uses separate guest credential stores for keys and the primary connected app', () => {
    const key = modes.find((mode) => mode.provider === 'openai' && mode.mode === 'api-key');
    const chatgpt = modes.find((mode) => mode.mode === 'chatgpt');
    expect(chatgpt).toMatchObject({ kind: 'host-login', client: { agent: 'opencode' } });
    expect(chatgpt?.credential.env).not.toBe(key?.credential.env);
    expect(chatgpt?.environment?.XDG_DATA_HOME).not.toBe(key?.environment?.XDG_DATA_HOME);
    expect(chatgpt?.guestArgs).toEqual(['--standalone']);
    expect(chatgpt?.prepareGuest).toContain('opencode-auth');
    expect(chatgpt?.prepareGuest?.join(' ')).toContain(CHATGPT_DATA_DIRECTORY);
  });

  it('requires the expected text and successful completion in the same message', () => {
    const mode = modes.find((entry) => entry.provider === 'anthropic');
    const text = { type: 'text', part: { messageID: 'msg_1', text: 'ABX_AUTH_OK' } };
    const completion = { type: 'step_finish', part: { messageID: 'msg_1', reason: 'stop' } };
    const lines = [text, completion].map((event) => JSON.stringify(event)).join('\n');
    expect(mode?.probe?.success(lines)).toBe(true);
    expect(mode?.probe?.success(lines + '\n{"type":"error"}')).toBe(false);
    const incomplete = [text, { ...completion, part: { ...completion.part, messageID: 'msg_2' } }];
    expect(mode?.probe?.success(incomplete.map((event) => JSON.stringify(event)).join('\n'))).toBe(
      false,
    );
  });
});
