import { decodeJson, isRecord } from '@agent-box/agent-api';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { codexTokenProgram } from './codex-rpc.ts';

const NODE = process.execPath;
const EXECUTABLE = 0o700;
const directories: Array<string> = [];

// Stands in for `codex app-server`: answers the handshake, then echoes the status request.
const APP_SERVER = [
  "const lines = require('node:readline').createInterface({ input: process.stdin });",
  String.raw`const reply = (message) => process.stdout.write(JSON.stringify(message) + "\n");`,
  'let initialized = false;',
  "lines.on('line', (line) => {",
  '  const message = JSON.parse(line);',
  "  if (message.method === 'initialize') reply({ id: message.id, result: { ready: true } });",
  "  if (message.method === 'initialized') initialized = true;",
  "  if (message.method === 'getAuthStatus') {",
  '    const result = { authMethod: "chatgpt", authToken: "bearer", initialized };',
  '    reply({ id: message.id, result: { ...result, params: message.params, argv: process.argv.slice(2) } });',
  '  }',
  '});',
];
const REJECTING_SERVER = [
  "const lines = require('node:readline').createInterface({ input: process.stdin });",
  String.raw`lines.on('line', () => process.stdout.write(JSON.stringify({ id: 1, error: {} }) + '\n'));`,
];
const SILENT_SERVER = ['process.exit(0);'];
const CHATTY_SERVER = [
  String.raw`process.stdout.write('not json\n');`,
  'setInterval(() => {}, 1000);',
];

const stubBinary = (lines: Array<string>): string => {
  const directory = mkdtempSync(join(tmpdir(), 'abx-codex-rpc-'));
  directories.push(directory);
  const path = join(directory, 'codex');
  writeFileSync(path, [`#!${NODE}`, ...lines, ''].join('\n'));
  chmodSync(path, EXECUTABLE);
  return path;
};

type RunResult = {
  readonly code: number | null;
  readonly stdout: string;
};

const run = (binary: string, refresh: boolean): RunResult => {
  const args = ['-e', codexTokenProgram, '--', binary, String(refresh)];
  const result = spawnSync(NODE, args, { encoding: 'utf8', timeout: 20_000 });
  return { code: result.status, stdout: result.stdout };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('codexTokenProgram', () => {
  it('completes the handshake and prints only the auth status result', () => {
    const { code, stdout } = run(stubBinary(APP_SERVER), true);
    expect(code).toBe(0);
    expect(decodeJson(stdout)).toEqual({
      authMethod: 'chatgpt',
      authToken: 'bearer',
      initialized: true,
      params: { includeToken: true, refreshToken: true },
      argv: ['-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://'],
    });
  });

  it('asks for the stored token without a refresh unless one is requested', () => {
    const { code, stdout } = run(stubBinary(APP_SERVER), false);
    expect(code).toBe(0);
    const parsed = decodeJson(stdout);
    expect(isRecord(parsed) ? parsed.params : undefined).toEqual({
      includeToken: true,
      refreshToken: false,
    });
  });

  it('exits with status 1 and no output when the server fails, exits or sends bad output', () => {
    for (const server of [REJECTING_SERVER, SILENT_SERVER, CHATTY_SERVER]) {
      expect(run(stubBinary(server), false)).toEqual({ code: 1, stdout: '' });
    }

    expect(run('/nonexistent/codex', false)).toEqual({ code: 1, stdout: '' });
  });
});
