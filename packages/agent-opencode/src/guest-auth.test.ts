import { runGuestScript } from '@agent-box/agent-api/testing';
import { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import {
  CHATGPT_DATA_DIRECTORY,
  CHATGPT_HANDLE_ENV,
  prepareChatGPTConnection,
} from './guest-auth.ts';

const HANDLE = 'SMOL_PLACEHOLDER_OPENAI_1234567890ABCDEF1234567890ABCDEF';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'abx-opencode-guest-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('OpenCode connected-app guest import', () => {
  it('refuses a raw token or an unexpected data directory before creating any store', () => {
    const directory = join(home, CHATGPT_DATA_DIRECTORY);
    expect(prepare('fixture-raw-token', directory)).toBe(1);
    expect(prepare(HANDLE, join(home, 'elsewhere'))).toBe(1);
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(join(home, 'elsewhere'))).toBe(false);
  });

  it('refuses a home directory that other users can write', () => {
    chmodSync(home, 0o777);
    expect(prepare(HANDLE, join(home, CHATGPT_DATA_DIRECTORY))).toBe(1);
    expect(existsSync(join(home, CHATGPT_DATA_DIRECTORY))).toBe(false);
  });
});

const prepare = (handle: string, directory: string): number | null => {
  return runGuestScript(prepareChatGPTConnection, {
    HOME: home,
    XDG_DATA_HOME: directory,
    [CHATGPT_HANDLE_ENV]: handle,
  }).status;
};
