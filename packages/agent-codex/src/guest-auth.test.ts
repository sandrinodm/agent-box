import { decodeJson, isRecord } from '@agent-box/agent-api';
import { runGuestScript } from '@agent-box/agent-api/testing';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { codexAuthProbe } from './auth-probe.ts';
import { codexProviderArgs, prepareCodexDevice } from './guest-auth.ts';

const ACCOUNT = 'fixture-account-id';
const HANDLE = 'SMOL_PLACEHOLDER_CODEX_CHATGPT_1234567890ABCDEF1234567890ABCDEF';
const NATIVE_SETTINGS = 'model = "fixture-model"\n';
const NATIVE_AUTH = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { access_token: 'fixture-native' },
});
const MESSAGE = JSON.stringify({
  type: 'item.completed',
  item: { type: 'agent_message', text: 'ABX_AUTH_OK' },
});
const COMPLETE = JSON.stringify({ type: 'turn.completed' });
const FAIL = JSON.stringify({ type: 'turn.failed' });
const FILE_PERMISSION_BITS = 0o777;

const prepare = (home: string, token: string): { status: number | null } => {
  return runGuestScript(prepareCodexDevice, {
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    ABX_CODEX_ACCOUNT_ID: ACCOUNT,
    ABX_CODEX_ACCESS_TOKEN: token,
  });
};

describe('Codex managed guest authentication', () => {
  it.skipIf(process.getuid?.() === 0)('persists only the VM handle and dummy identity', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-codex-guest-'));
    const authFile = join(home, '.codex', 'auth.json');
    const settings = join(home, '.codex', 'config.toml');
    try {
      expect(prepare(home, 'fixture-raw-token').status).toBe(1);
      expect(prepare(home, HANDLE).status).toBe(0);
      writeFileSync(settings, NATIVE_SETTINGS);
      expect(prepare(home, HANDLE).status).toBe(0);

      const entry = decodeJson(readFileSync(authFile, 'utf8'));
      const tokens = isRecord(entry) && isRecord(entry.tokens) ? entry.tokens : undefined;
      expect(isRecord(entry) ? entry.auth_mode : undefined).toBe('chatgptAuthTokens');
      expect(tokens).toMatchObject({
        access_token: HANDLE,
        refresh_token: '',
        account_id: ACCOUNT,
      });
      expect(
        typeof tokens?.id_token === 'string' && tokens.id_token.endsWith('.agent-box-guest'),
      ).toBe(true);
      expect(statSync(authFile).mode & FILE_PERMISSION_BITS).toBe(0o600);
      expect(readFileSync(settings, 'utf8')).toBe(NATIVE_SETTINGS);

      writeFileSync(authFile, NATIVE_AUTH);
      expect(prepare(home, HANDLE).status).toBe(1);
      expect(readFileSync(authFile, 'utf8')).toBe(NATIVE_AUTH);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses independent HTTP providers and requires a completed probe turn', () => {
    const api = codexProviderArgs('api-key');
    const device = codexProviderArgs('device');
    expect(api).toContain('model_providers.abx-api-key.base_url="https://api.openai.com/v1"');
    expect(api).toContain('model_providers.abx-api-key.env_key="OPENAI_API_KEY"');
    expect(device).toContain(
      'model_providers.abx-chatgpt.base_url="https://chatgpt.com/backend-api/codex"',
    );
    expect(device).toContain('model_providers.abx-chatgpt.requires_openai_auth=true');
    expect(device).toContain('model_providers.abx-chatgpt.supports_websockets=false');
    expect(codexAuthProbe.success([MESSAGE, COMPLETE].join('\n'))).toBe(true);
    expect(codexAuthProbe.success([MESSAGE, COMPLETE, FAIL].join('\n'))).toBe(false);
    expect(codexAuthProbe.success(MESSAGE)).toBe(false);
    expect(codexAuthProbe.success(COMPLETE)).toBe(false);
  });
});
