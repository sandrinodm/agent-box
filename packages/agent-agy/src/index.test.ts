import { bindsCredential } from '@agent-box/agent-api';
import { describe, expect, it } from 'vite-plus/test';

import { agy } from './index.ts';

const apiKey = agy.authModes.filter(bindsCredential).find((entry) => entry.mode === 'api-key');

describe('Antigravity account login', () => {
  it('warns that a consumer login inside a box can suspend Antigravity access', () => {
    const account = agy.authModes.find((entry) => entry.mode === 'account');
    expect(account?.detail).toContain('Warning:');
    expect(account?.detail).toContain('google/api-key');
  });
});

describe('Antigravity API-key authentication', () => {
  it('configures the Gemini provider before running the model', () => {
    expect(apiKey?.credential).toEqual({
      name: 'gemini',
      env: 'GEMINI_API_KEY',
      host: 'generativelanguage.googleapis.com',
    });
    expect(apiKey?.prepareGuest?.at(-1)).toContain('"modelProvider":"gemini"');
  });

  it('rejects error results and unstructured replies', () => {
    const probe = apiKey?.probe;
    expect(probe?.success('{"status":"SUCCESS","response":"ABX_AUTH_OK"}')).toBe(true);
    expect(probe?.success('{"status":"ERROR","response":"ABX_AUTH_OK"}')).toBe(false);
    expect(probe?.success('ABX_AUTH_OK')).toBe(false);
  });
});
