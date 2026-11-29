import { ImageError } from '@agent-box/images';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { ClassifiedError } from './errors.ts';

import { UsageError } from '../commands/usage-error.ts';
import { CliError } from './cli-error.ts';
import { reportFailure } from './report-failure.ts';

const MAIN = join(import.meta.dirname, '../main.ts');

type Setup = {
  argv?: Array<string>;
  env?: Record<string, string>;
  hasTerminal?: boolean;
};

const report = (error: unknown, isTerminal: boolean, setup: Setup = {}) => {
  const written: Array<string> = [];
  const status = reportFailure(error, {
    argv: setup.argv ?? ['rm'],
    stderr: (text) => {
      written.push(text);
    },
    isTerminal: () => isTerminal,
    hasTerminal: () => setup.hasTerminal ?? true,
    env: setup.env ?? {},
  });
  return { status, written };
};

const envelope = (error: ClassifiedError): string => JSON.stringify({ error });

describe('reportFailure', () => {
  it('prefixes the message with abx when stderr is not a terminal', () => {
    const { status, written } = report(new Error('Box fix-auth is running.'), false);
    expect(written).toEqual(['abx: Box fix-auth is running.']);
    expect(status).toBe(1);
  });

  it('exits with 2 for a usage error', () => {
    const { status, written } = report(new UsageError('Unknown command "bogus".'), false);
    expect(written).toEqual(['abx: Unknown command "bogus".']);
    expect(status).toBe(2);
  });

  it('exits with 1 for any other failure, including a thrown non-error', () => {
    expect(report(new TypeError('broken'), false).status).toBe(1);
    const { status, written } = report('text', false);
    expect(written).toEqual(['abx: Unknown failure.']);
    expect(status).toBe(1);
  });

  it('escapes control characters in the message', () => {
    const { written } = report(new Error('bad \u001b[31mname'), false);
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain('\u001b');
  });

  it('writes one diagnostic that carries the message on a terminal', () => {
    const { status, written } = report(new UsageError('Name the boxes.'), true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Name the boxes.');
    expect(status).toBe(2);
  });
});

describe('reportFailure with JSON requested', () => {
  it('writes only the error envelope for --json', () => {
    const error = new ImageError('image-missing', 'No offline base template is installed.');
    const { status, written } = report(error, true, { argv: ['ls', '--json'] });
    expect(written).toHaveLength(1);
    expect(written[0]).toBe(
      envelope({
        code: 'image-missing',
        message: 'No offline base template is installed.',
        hint: 'Run abx image build.',
        retryable: false,
      }),
    );
    expect(status).toBe(1);
  });

  it('writes the envelope for ABX_JSON=1 without --json', () => {
    const error = new CliError('lock-busy', 'Box t1 is locked.');
    const { written } = report(error, false, { env: { ABX_JSON: '1' } });
    expect(written[0]).toBe(
      envelope({ code: 'lock-busy', message: 'Box t1 is locked.', hint: null, retryable: true }),
    );
  });

  it('classifies a usage error as usage and keeps its exit status', () => {
    const { status, written } = report(new UsageError('Unknown option "--bogus".'), false, {
      argv: ['ls', '--bogus', '--json'],
    });
    expect(written[0]).toContain('"code":"usage"');
    expect(status).toBe(2);
  });

  it('ignores --json after the guest separator and any other ABX_JSON value', () => {
    const guest = report(new Error('Failed.'), false, {
      argv: ['shell', 't1', '--', 'x', '--json'],
    });
    expect(guest.written).toEqual(['abx: Failed.']);
    const off = report(new Error('Failed.'), false, { env: { ABX_JSON: '0' } });
    expect(off.written).toEqual(['abx: Failed.']);
  });

  it('escapes terminal controls in the envelope like the text diagnostic', () => {
    const { written } = report(new Error('bad \u009b31m \u202ename'), false, { argv: ['--json'] });
    expect(written[0]).not.toContain('\u009b');
    expect(written[0]).not.toContain('\u202e');
    expect(written[0]).toContain('"code":"internal"');
  });

  it('reports a thrown non-error as internal', () => {
    const { written } = report('text', false, { argv: ['--json'] });
    expect(written[0]).toBe(
      envelope({ code: 'internal', message: 'Unknown failure.', hint: null, retryable: false }),
    );
  });
});

describe('reportFailure for one-shot launches', () => {
  it('exits with 125 for any failure of a one-shot run or shell', () => {
    const missing = new ImageError('image-missing', 'No offline base template is installed.');
    expect(report(missing, false, { argv: ['shell', 't1', '--', 'true'] }).status).toBe(125);
    expect(report(missing, false, { argv: ['claude', 't1', '--no-tty'] }).status).toBe(125);
    const usage = new UsageError('Unknown option "--bogus".');
    expect(report(usage, false, { argv: ['shell', 't1', '--bogus', '--', 'true'] }).status).toBe(
      125,
    );
    const needs = new CliError('needs-terminal', 'An interactive shell needs a terminal.');
    expect(report(needs, false, { argv: ['shell'], hasTerminal: false }).status).toBe(125);
  });

  it('keeps 1 and 2 for an attached launch and for other commands', () => {
    const missing = new ImageError('image-missing', 'No offline base template is installed.');
    expect(report(missing, false, { argv: ['claude', 't1'] }).status).toBe(1);
    expect(report(missing, false, { argv: ['rm', 't1'], hasTerminal: false }).status).toBe(1);
    const usage = new UsageError('Unknown option "--bogus".');
    expect(report(usage, false, { argv: ['shell', '--bogus'] }).status).toBe(2);
  });
});

/**
 * Runs the entry point from source, so the whole path from argv to exit status is covered.
 */
const runMain = (args: Array<string>, env: Record<string, string> = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'abx-report-home-'));
  try {
    const result = spawnSync(process.execPath, [MAIN, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ABX_HOME: join(home, 'state'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    const lines = result.stderr.trimEnd().split('\n');
    return { status: result.status, stdout: result.stdout, last: lines.at(-1) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

describe('the entry point', () => {
  it('ends stderr with the envelope and leaves stdout empty for --json and ABX_JSON=1', () => {
    for (const [args, env] of [
      [['ls', '--bogus', '--json'], {}],
      [['ls', '--bogus'], { ABX_JSON: '1' }],
    ] as const) {
      const result = runMain([...args], env);
      expect(result.stdout).toBe('');
      expect(result.last?.startsWith('{"error":{"code":"usage",')).toBe(true);
      expect(result.status).toBe(2);
    }
  });

  it('exits with 125 for a usage error in a one-shot shell', () => {
    const result = runMain(['shell', 't1', '--bogus', '--json', '--', 'true']);
    expect(result.status).toBe(125);
    expect(result.stdout).toBe('');
    expect(result.last?.startsWith('{"error":{"code":"usage",')).toBe(true);
  });

  it('prints text when --json only appears after the guest separator', () => {
    const result = runMain(['shell', 't1', '--bogus', '--', 'echo', '--json']);
    expect(result.status).toBe(125);
    expect(result.last?.startsWith('abx: Unknown option "--bogus"')).toBe(true);
  });
});
