import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { OpenCodeAuthPayload } from '../types.ts';

import { parseJson } from '../json.ts';
import { importOpenCodeAuth } from './opencode-auth.ts';

const HANDLE_ENV = 'ABX_OPENCODE_CHATGPT_BEARER';
const DATA_DIRECTORY = '.abx-opencode-chatgpt';
const HANDLE_ONE = 'SMOL_PLACEHOLDER_OPENAI_1234567890ABCDEF1234567890ABCDEF';
const HANDLE_TWO = 'SMOL_PLACEHOLDER_OPENAI_FEDCBA0987654321FEDCBA0987654321';
const HANDLE_PATTERN = '^SMOL_PLACEHOLDER_OPENAI_[0-9A-F]{32}$';
const CLI_TIMEOUT_MS = 5000;
const CLI_OUTPUT_LIMIT_BYTES = 64 * 1024;
const EXTERNAL_EXPIRY_MS = 8_640_000_000_000_000;
const MODE_BITS = 0o777;

const PAYLOAD: OpenCodeAuthPayload = {
  handleEnv: HANDLE_ENV,
  handlePattern: HANDLE_PATTERN,
  dataDirectory: DATA_DIRECTORY,
  cliTimeoutMs: CLI_TIMEOUT_MS,
  cliOutputLimitBytes: CLI_OUTPUT_LIMIT_BYTES,
  externalExpiryMs: EXTERNAL_EXPIRY_MS,
};

type SavedOpenCodeEnv = {
  readonly HOME: string | undefined;
  readonly XDG_DATA_HOME: string | undefined;
  readonly handle: string | undefined;
};

let home: string;
let binDir: string;
let savedEnv: SavedOpenCodeEnv;

beforeEach(() => {
  savedEnv = {
    HOME: process.env.HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    handle: process.env[HANDLE_ENV],
  };
  home = mkdtempSync(join(tmpdir(), 'abx-guest-opencode-home-'));
  binDir = mkdtempSync(join(tmpdir(), 'abx-guest-opencode-bin-'));
  process.env.HOME = home;
  process.env.XDG_DATA_HOME = join(home, DATA_DIRECTORY);
  process.env[HANDLE_ENV] = HANDLE_ONE;
});

afterEach(() => {
  restoreEnv('HOME', savedEnv.HOME);
  restoreEnv('XDG_DATA_HOME', savedEnv.XDG_DATA_HOME);
  restoreEnv(HANDLE_ENV, savedEnv.handle);
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

describe('importOpenCodeAuth', () => {
  it('refuses a raw token, mismatched XDG_DATA_HOME, or world-writable home before writes', () => {
    const fakeCli = writeFakeOpenCode(binDir);
    const dataDir = join(home, DATA_DIRECTORY);

    process.env[HANDLE_ENV] = 'fixture-raw-token';
    expect(() => importOpenCodeAuth(PAYLOAD, fakeCli)).toThrow(/failed validation/);
    expect(existsSync(dataDir)).toBe(false);

    process.env[HANDLE_ENV] = HANDLE_ONE;
    process.env.XDG_DATA_HOME = join(home, 'elsewhere');
    expect(() => importOpenCodeAuth(PAYLOAD, fakeCli)).toThrow(/failed validation/);
    expect(existsSync(join(home, 'elsewhere'))).toBe(false);

    process.env.XDG_DATA_HOME = dataDir;
    chmodSync(home, 0o777);
    expect(() => importOpenCodeAuth(PAYLOAD, fakeCli)).toThrow(/not privately owned/);
    expect(existsSync(dataDir)).toBe(false);
  });

  it('tightens pre-existing directories, imports, stays idempotent, and rotates handles', () => {
    const fakeCli = writeFakeOpenCode(binDir);
    const dataDir = join(home, DATA_DIRECTORY);
    const storeDir = join(dataDir, 'opencode');
    mkdirSync(storeDir, { recursive: true });
    chmodSync(dataDir, 0o755);
    chmodSync(storeDir, 0o755);

    importOpenCodeAuth(PAYLOAD, fakeCli);
    expect(statSync(dataDir).mode & MODE_BITS).toBe(0o700);
    expect(statSync(storeDir).mode & MODE_BITS).toBe(0o700);

    const logPath = join(binDir, 'calls.log');
    expect(readLines(logPath)).toEqual([
      'auth export --standalone',
      'auth import --standalone',
      'auth export --standalone',
    ]);

    importOpenCodeAuth(PAYLOAD, fakeCli);
    expect(readLines(logPath)).toEqual([
      'auth export --standalone',
      'auth import --standalone',
      'auth export --standalone',
      'auth export --standalone',
    ]);

    process.env[HANDLE_ENV] = HANDLE_TWO;
    importOpenCodeAuth(PAYLOAD, fakeCli);
    expect(readLines(logPath)).toEqual([
      'auth export --standalone',
      'auth import --standalone',
      'auth export --standalone',
      'auth export --standalone',
      'auth export --standalone',
      'auth logout openai cred_abx_chatgpt --standalone',
      'auth import --standalone',
      'auth export --standalone',
    ]);

    const stored = parseJson(readFileSync(join(binDir, 'store.json'), 'utf8'));
    expect(stored).toEqual([
      {
        id: 'cred_abx_chatgpt',
        integrationID: 'openai',
        label: 'Agent Box',
        active: true,
        value: {
          type: 'oauth',
          methodID: 'chatgpt-token-sharing',
          access: HANDLE_TWO,
          refresh: '',
          expires: EXTERNAL_EXPIRY_MS,
        },
      },
    ]);
  });

  it('rejects a shared SQLite store file or an unexpected existing export record', () => {
    const fakeCli = writeFakeOpenCode(binDir);
    const storeDir = join(home, DATA_DIRECTORY, 'opencode');
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const dbFile = join(storeDir, 'opencode.db');
    writeFileSync(dbFile, 'sqlite', { mode: 0o644 });
    chmodSync(dbFile, 0o644);
    expect(() => importOpenCodeAuth(PAYLOAD, fakeCli)).toThrow(/ownership or mode checks/);

    chmodSync(dbFile, 0o600);
    writeFileSync(
      join(binDir, 'store.json'),
      JSON.stringify([{ id: 'user_cred', integrationID: 'openai', active: true, value: {} }]),
    );
    expect(() => importOpenCodeAuth(PAYLOAD, fakeCli)).toThrow(/does not match managed record/);
  });
});

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
};

const readLines = (path: string): Array<string> => {
  return readFileSync(path, 'utf8').trim().split('\n');
};

const writeFakeOpenCode = (directory: string): string => {
  const scriptPath = join(directory, 'opencode');
  const storePath = join(directory, 'store.json');
  const logPath = join(directory, 'calls.log');
  writeFileSync(storePath, '[]');
  const lines = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    `const storePath = ${JSON.stringify(storePath)};`,
    `const logPath = ${JSON.stringify(logPath)};`,
    'const args = process.argv.slice(2);',
    String.raw`fs.appendFileSync(logPath, args.join(" ") + "\n");`,
    'if (args[0] === "auth" && args[1] === "export") {',
    '  process.stdout.write(fs.readFileSync(storePath, "utf8"));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "auth" && args[1] === "logout") {',
    '  fs.writeFileSync(storePath, "[]");',
    '  process.exit(0);',
    '}',
    'if (args[0] === "auth" && args[1] === "import") {',
    '  const input = fs.readFileSync(0, "utf8");',
    '  fs.writeFileSync(storePath, input);',
    '  process.exit(0);',
    '}',
    'process.exit(1);',
  ];
  writeFileSync(scriptPath, lines.join('\n') + '\n', { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
};
