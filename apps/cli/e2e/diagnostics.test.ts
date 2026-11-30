import { parseJsonLines } from '@agent-box/agent-api';
import { SUPPORTED_VERSION } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { SMOLVM, TARGET } from './host.ts';

/**
 * The native binary exercises the same filesystem calls and stack traces as an installed CLI.
 */
const BINARY = join(import.meta.dirname, '../../../build/abx');

/**
 * Unix permission bits excluding file type and special flags.
 */
const MODE_BITS = 0o777;

/**
 * `abx ls` requires KVM on Linux. No-VM runners lack access, and the KVM job covers this path.
 */
const LINUX_WITHOUT_KVM = TARGET.os === 'linux' && !canAccessKvm();

let root: string;
let home: string;
let logs: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-diagnostics-')));
  home = join(root, 'state');
  logs = join(home, 'logs');
  mkdirSync(join(root, 'project'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Each launch uses the test's isolated environment and backend path.
 */
const run = (...args: Array<string>) => runWithEngine(join(root, 'smolvm'), args);

/**
 * Runs the compiled diagnostic paths with the selected engine and private state.
 */
const runWithEngine = (engine: string, args: Array<string>) =>
  spawnSync(BINARY, args, {
    cwd: join(root, 'project'),
    env: {
      ABX_HOME: home,
      HOME: root,
      TMPDIR: root,
      ABX_SMOLVM: engine,
      ABX_SMOLVM_STATE_DIR: join(root, 'engine'),
      SECRET: 'env-canary',
    },
    encoding: 'utf8',
  });

/**
 * Initializes a private layout without running a command that would create its own logs.
 */
const initialize = (): void => {
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, 'layout.json'), '{"layout":2}\n', { mode: 0o600 });
};

/**
 * Reads all daily files so checks also cover a command crossing UTC midnight.
 */
const readLogs = (): string =>
  readdirSync(logs)
    .toSorted()
    .map((name) => readFileSync(join(logs, name), 'utf8'))
    .join('');

describe('compiled diagnostic logging', () => {
  it('starts logging when the first writing command initializes a home', () => {
    expect(run('--version').status).toBe(0);
    expect(existsSync(home)).toBe(false);
    expect(run('--no-git', 'workspace', 'new').status).toBe(0);
    const [daily] = readdirSync(logs);
    expect(daily).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/u);
    const path = join(logs, daily!);
    expect(statSync(logs).mode & MODE_BITS).toBe(0o700);
    expect(statSync(path).mode & MODE_BITS).toBe(0o600);
    expect(parseJsonLines(readFileSync(path, 'utf8'))).toEqual([
      expect.objectContaining({ event: 'start', runId: expect.any(String) }),
      expect.objectContaining({ event: 'command', command: 'workspace new' }),
      expect.objectContaining({ event: 'options', flags: ['--no-git'] }),
      expect.objectContaining({ event: 'exit', status: 0 }),
    ]);
  });

  it('appends host steps and failure locations without raw input', () => {
    initialize();
    const failed = run('image', 'build', 'codex', '--json');
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('"code":"host-dependency-missing"');
    expect(run('--no-git', 'shell', '--', 'guest-canary').status).toBe(125);
    const invalid = run('status', '--private-canary', '--json');
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('--private-canary');
    expect(run('unknown-command-canary').status).toBe(2);
    const content = readLogs();
    expect(parseJsonLines(content)).toContainEqual(
      expect.objectContaining({ event: 'usage-rejected', reason: 'unknown-command' }),
    );
    expect(content).toContain('"label":"Open smolvm"');
    expect(content).toContain('"dependency":"smolvm"');
    expect(parseJsonLines(content)).toContainEqual(
      expect.objectContaining({ event: 'failed', code: 'host-dependency-missing', status: 125 }),
    );
    expect(content).toMatch(/apps\/cli\/src\/[a-z/-]+\.ts:\d+:\d+/u);
    expect(content).not.toMatch(/canary/u);
    expect(content).not.toContain(root);
  });

  it.skipIf(LINUX_WITHOUT_KVM)(
    'writes the in-flight backend call before the child runs and records its outcome',
    () => {
      initialize();
      if (TARGET.os === 'linux') {
        exerciseLinuxBackendLogging();
        return;
      }

      const backend = join(root, 'smolvm');
      writeFileSync(
        backend,
        [
          '#!/bin/sh',
          `if [ "$1" = --version ]; then echo "${SUPPORTED_VERSION}"; exit 0; fi`,
          'cat "${0%/*}"/state/logs/*.jsonl > "$0.snapshot"',
          'if [ -f "$0.fail" ]; then echo backend-output-canary >&2; exit 23; fi',
          'echo "[]"',
        ].join('\n'),
        { mode: 0o700 },
      );

      expect(run('ls', '--all', '--json').status).toBe(0);
      const snapshot = parseJsonLines(readFileSync(backend + '.snapshot', 'utf8'));
      expect(snapshot?.at(-1)).toMatchObject({ event: 'backend-start', operation: 'list' });
      expect(parseJsonLines(readLogs())).toContainEqual(
        expect.objectContaining({
          event: 'backend-finish',
          operation: 'list',
          durationMs: expect.any(Number),
          outcome: { machineCount: 0 },
        }),
      );

      writeFileSync(backend + '.fail', '');
      const failed = run('ls', '--all', '--json');
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('backend-output-canary');
      const content = readLogs();
      expect(parseJsonLines(content)).toContainEqual(
        expect.objectContaining({
          event: 'backend-failed',
          operation: 'list',
          exitCode: 23,
          durationMs: expect.any(Number),
        }),
      );
      expect(content).not.toContain('canary');
    },
  );

  it('records setup problems even when the status command succeeds', () => {
    initialize();
    writeFileSync(join(root, 'smolvm'), '#!/bin/sh\necho version-canary\n', { mode: 0o700 });
    mkdirSync(join(home, 'images'));
    writeFileSync(join(home, 'images', 'current.json'), '{');
    expect(run('--no-git', 'status', '--json').status).toBe(0);
    const content = readLogs();
    expect(parseJsonLines(content)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'backend-finish',
          operation: 'probe',
          outcome: { probe: TARGET.os === 'linux' ? 'version-unreadable' : 'version-mismatch' },
        }),
        expect.objectContaining({
          event: 'readiness',
          image: 'damaged',
          missingRequirements: expect.arrayContaining(['smolvm']),
          workspace: 'scratch',
        }),
        expect.objectContaining({ event: 'exit', status: 0 }),
      ]),
    );
    expect(content).not.toContain('canary');
  });

  it('leaves foreign homes and linked destinations alone and preserves the command result', () => {
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, 'foreign'), '');
    expect(run('--version').status).toBe(0);
    expect(existsSync(logs)).toBe(false);
    writeFileSync(join(home, 'layout.json'), '{"layout":2}', { mode: 0o600 });
    const outside = join(root, 'outside');
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, logs);
    expect(run('--version').stderr).toBe('');
    expect(readdirSync(outside)).toEqual([]);
    unlinkSync(logs);
    mkdirSync(logs, { mode: 0o700 });
    const target = join(outside, 'target');
    writeFileSync(target, 'original', { mode: 0o600 });
    const daily = join(logs, new Date().toISOString().split('T')[0] + '.jsonl');
    for (const link of [symlinkSync, linkSync]) {
      link(target, daily);
      expect(run('--version').status).toBe(0);
      expect(readFileSync(target, 'utf8')).toBe('original');
      rmSync(daily);
    }
  });

  it('prunes expired daily logs and preserves unrelated files', () => {
    initialize();
    mkdirSync(logs, { mode: 0o700 });
    writeFileSync(join(logs, '2000-01-01.jsonl'), '');
    writeFileSync(join(logs, 'notes.txt'), '');
    expect(run('--version').status).toBe(0);
    expect(readdirSync(logs).toSorted()).toEqual([expect.stringMatching(/\.jsonl$/u), 'notes.txt']);
  });
});

/**
 * Whether this process can open /dev/kvm for reading and writing.
 */
function canAccessKvm(): boolean {
  try {
    accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Exercises actual list calls with a new and a damaged Linux engine database.
 */
function exerciseLinuxBackendLogging(): void {
  const state = join(root, 'engine');
  const db = join(state, '.local/share/smolvm/server/smolvm.db');
  const seeded = spawnSync(SMOLVM, ['machine', 'ls', '--state-dir', state, '--json'], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root },
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (seeded.status !== 0) {
    throw new Error(seeded.stderr || String(seeded.error));
  }

  expect(existsSync(db)).toBe(true);
  const listed = runWithEngine(SMOLVM, ['ls', '--all', '--json']);
  expect({ status: listed.status, stderr: listed.stderr }).toEqual({
    status: 0,
    stderr: expect.any(String),
  });
  expect(parseJsonLines(readLogs())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: 'backend-start', operation: 'list' }),
      expect.objectContaining({
        event: 'backend-finish',
        operation: 'list',
        durationMs: expect.any(Number),
        outcome: { machineCount: 0 },
      }),
    ]),
  );

  // Corrupt only the disposable database to force a real backend failure after probing.
  rmSync(dirname(db), { recursive: true });
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db, 'invalid sqlite');
  const damaged = runWithEngine(SMOLVM, ['ls', '--all', '--json']);
  expect({ status: damaged.status, stderr: damaged.stderr }).toEqual({
    status: 1,
    stderr: expect.any(String),
  });
  expect(parseJsonLines(readLogs())).toContainEqual(
    expect.objectContaining({
      event: 'backend-failed',
      operation: 'list',
      exitCode: expect.any(Number),
    }),
  );
}
