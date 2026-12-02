import {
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('./linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

import { createSmolvm } from './smolvm.ts';

const VERSION = 'smolvm 1.38.2';
const MARKER = '--call--';
const ENV_NAMES = ['ABX_SMOLVM', 'ABX_SMOLVM_STATE_DIR'];

let directory: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-smolvm-machine-'));
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
  }

  delete process.env.ABX_SMOLVM_STATE_DIR;
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }

  rmSync(directory, { recursive: true, force: true });
});

// A stand-in smolvm. It answers --version, appends every call's arguments and stdin to a log, and
// then prints the contents of `stdout`, prints `stderr` to stderr and exits with `code` when those
// files exist next to it.
const installFakeSmolvm = (version = VERSION): void => {
  const binary = join(directory, 'smolvm');
  const script = [
    '#!/bin/sh',
    `if test "$1" = --version; then echo '${version}'; exit 0; fi`,
    `dir='${directory}'`,
    `{ printf '%s\\n' "$@"; echo '${MARKER}'; } >> "$dir/argv.log"`,
    'if test -f "$dir/stdin-wanted"; then cat > "$dir/stdin.log"; fi',
    'if test -n "$ABX_TEST_KEY"; then printf %s "$ABX_TEST_KEY" > "$dir/key.log"; fi',
    'if test -f "$dir/stdout"; then cat "$dir/stdout"; fi',
    'if test -f "$dir/stderr"; then cat "$dir/stderr" >&2; fi',
    'if test -f "$dir/code"; then exit "$(cat "$dir/code")"; fi',
  ].join('\n');
  writeFileSync(binary, script, { mode: 0o700 });
  process.env.ABX_SMOLVM = binary;
};

const reply = (answer: { stdout?: string; stderr?: string; code?: number }): void => {
  if (answer.stdout !== undefined) {
    writeFileSync(join(directory, 'stdout'), answer.stdout);
  }

  if (answer.stderr !== undefined) {
    writeFileSync(join(directory, 'stderr'), answer.stderr);
  }

  if (answer.code !== undefined) {
    writeFileSync(join(directory, 'code'), String(answer.code));
  }
};

const calls = (): Array<Array<string>> => {
  const log = join(directory, 'argv.log');
  if (!existsSync(log)) {
    return [];
  }

  return readFileSync(log, 'utf8')
    .split(`${MARKER}\n`)
    .filter((block) => block !== '')
    .map((block) => block.split('\n').slice(0, -1));
};

const vm = (name = 'abx-1') => {
  installFakeSmolvm();
  return createSmolvm().machine(name);
};

describe('smolvm backend', () => {
  it('requires an absolute override path', () => {
    process.env.ABX_SMOLVM = 'smolvm';
    expect(() => createSmolvm()).toThrow('ABX_SMOLVM must be an absolute executable path.');
  });

  it('reports a missing override binary', () => {
    process.env.ABX_SMOLVM = join(directory, 'absent');
    expect(() => createSmolvm()).toThrow('Could not find smolvm. Set ABX_SMOLVM');
  });

  it('refuses a release other than the supported one and escapes what it printed', () => {
    installFakeSmolvm('smolvm 9.9.9\u001b[31m');
    expect(() => createSmolvm()).toThrow(
      String.raw`Expected smolvm 1.38.2. Found smolvm 9.9.9\u001b[31m.`,
    );
  });

  it('requires an absolute state directory', () => {
    installFakeSmolvm();
    process.env.ABX_SMOLVM_STATE_DIR = 'relative';
    expect(() => createSmolvm()).toThrow('ABX_SMOLVM_STATE_DIR must be an absolute path.');
  });

  it('runs smolvm in a scrubbed environment', () => {
    installFakeSmolvm();
    process.env.ABX_BACKEND_TEST_SECRET = 'leak';
    try {
      const invocation = createSmolvm().machine('abx-1').invocation(['true'], {}, false);
      expect(Object.keys(invocation.env).toSorted()).toEqual(['HOME', 'LANG', 'PATH']);
      expect(invocation.env.PATH?.startsWith('/usr/bin:/bin')).toBe(true);
      expect(invocation.binary).toBe(join(directory, 'smolvm'));
    } finally {
      delete process.env.ABX_BACKEND_TEST_SECRET;
    }
  });
});

describe('machine lifecycle commands', () => {
  it('starts and stops a machine by name, with force only when asked', () => {
    const machine = vm();
    machine.start();
    machine.stop();
    machine.stop({ force: true });
    expect(calls()).toEqual([
      ['machine', 'start', '--name', 'abx-1'],
      ['machine', 'stop', '--name', 'abx-1'],
      ['machine', 'stop', '--name', 'abx-1', '--force'],
    ]);
  });

  it('puts a configured state directory before the command flags', () => {
    installFakeSmolvm();
    const state = join(directory, 'state', 'dir');
    process.env.ABX_SMOLVM_STATE_DIR = state;
    createSmolvm().machine('abx-1').stop();
    expect(calls()).toEqual([['machine', 'stop', '--state-dir', state, '--name', 'abx-1']]);
  });

  it('reports a failed start with the exit code and escaped output', () => {
    const machine = vm();
    reply({ code: 3, stderr: 'no disk\u001b[0m\n' });
    expect(() => machine.start()).toThrow(
      String.raw`Could not start machine (exit 3). no disk\u001b[0m`,
    );
  });

  it('hides smolvm output when a credential-bound start fails', () => {
    const machine = vm();
    reply({ code: 1, stderr: 'token ABX-SECRET rejected' });
    expect(() => machine.start({ ABX_TEST_KEY: 'ABX-SECRET' })).toThrow(
      'smolvm failed to start the credential-bound machine.',
    );
  });

  it('passes credential values only through the child environment', () => {
    const machine = vm();
    machine.start({ ABX_TEST_KEY: 'value-123' });
    expect(readFileSync(join(directory, 'key.log'), 'utf8')).toBe('value-123');
    expect(calls().flat().join(' ')).not.toContain('value-123');
  });

  it('refreshes and removes a named credential', () => {
    const machine = vm();
    machine.refreshCredential('anthropic', { ABX_TEST_KEY: 'fresh' });
    machine.removeCredential('anthropic');
    expect(calls()).toEqual([
      ['machine', 'credentials', 'refresh', '--name', 'abx-1', 'anthropic'],
      ['machine', 'credentials', 'remove', '--name', 'abx-1', 'anthropic'],
    ]);
    expect(readFileSync(join(directory, 'key.log'), 'utf8')).toBe('fresh');
  });

  it('reports a failed credential operation without smolvm output', () => {
    const machine = vm();
    reply({ code: 1, stderr: 'secret detail' });
    expect(() => machine.refreshCredential('anthropic', {})).toThrow(
      'smolvm failed to refresh the named credential.',
    );
    expect(() => machine.removeCredential('anthropic')).toThrow(
      'smolvm failed to remove the named credential.',
    );
  });
});

describe('machine exec', () => {
  it('runs as the agent user by default and returns the guest result', () => {
    const machine = vm();
    reply({ stdout: 'out', stderr: 'err', code: 7 });
    expect(machine.exec(['ls', '-l'])).toEqual({ code: 7, stdout: 'out', stderr: 'err' });
    expect(calls()).toEqual([
      ['machine', 'exec', '--name', 'abx-1', '--user', '1000:1000', '--', 'ls', '-l'],
    ]);
  });

  it('adds the working directory, user and environment before the command', () => {
    const machine = vm();
    machine.exec(['env'], { cwd: '/work', user: '0:0', env: { A: '1', B: 'two words' } });
    expect(calls()[0]).toEqual([
      'machine',
      'exec',
      '--name',
      'abx-1',
      '--user',
      '0:0',
      '--workdir',
      '/work',
      '--env',
      'A=1',
      '--env',
      'B=two words',
      '--',
      'env',
    ]);
  });

  it('keeps guest arguments after -- so they cannot become smolvm flags', () => {
    const machine = vm();
    machine.exec(['--user', 'root']);
    const argv = calls()[0] ?? [];
    expect(argv.slice(argv.indexOf('--') + 1)).toEqual(['--user', 'root']);
  });

  it('streams stdin to the guest with -i', () => {
    const machine = vm();
    writeFileSync(join(directory, 'stdin-wanted'), '');
    machine.exec(['tic', '-x', '-'], { stdin: 'terminfo source' });
    expect(calls()[0]).toContain('-i');
    expect(readFileSync(join(directory, 'stdin.log'), 'utf8')).toBe('terminfo source');
  });
});

describe('machine invocation', () => {
  it('describes a terminal handoff without running anything', () => {
    const machine = vm();
    const invocation = machine.invocation(
      ['bash', '-l'],
      { cwd: '/work', user: '1000:1000' },
      true,
    );
    expect(invocation.binary).toBe(join(directory, 'smolvm'));
    expect(invocation.args).toEqual([
      'machine',
      'exec',
      '--name',
      'abx-1',
      '--user',
      '1000:1000',
      '-it',
      '--workdir',
      '/work',
      '--',
      'bash',
      '-l',
    ]);
    expect(Object.keys(invocation.env).toSorted()).toEqual(['HOME', 'LANG', 'PATH']);
    expect(calls()).toEqual([]);
  });

  it('streams a non-terminal command', () => {
    const machine = vm();
    const invocation = machine.invocation(['true'], {}, false);
    expect(invocation.args).toContain('-i');
    expect(invocation.args).toContain('--stream');
    expect(invocation.args).not.toContain('-it');
  });
});

describe('machine file transfer', () => {
  it('uploads a private file owned by the agent account', () => {
    const machine = vm();
    machine.copyTo('/host/file', '/tmp/file');
    expect(calls()).toEqual([
      [
        'machine',
        'cp',
        '--mode',
        '600',
        '--uid',
        '1000',
        '--gid',
        '1000',
        '--',
        '/host/file',
        'abx-1:/tmp/file',
      ],
    ]);
  });

  it('reports a failed upload', () => {
    const machine = vm();
    reply({ code: 1, stderr: 'disk full' });
    expect(() => machine.copyTo('/host/file', '/tmp/file')).toThrow(
      'Could not upload machine file (exit 1). disk full',
    );
  });

  it('downloads a guest file into a new private host file', () => {
    const machine = vm();
    reply({ stdout: 'bundle bytes' });
    const destination = join(directory, 'out.bundle');
    machine.copyFrom('/tmp/candidate.bundle', destination, 1024);
    expect(readFileSync(destination, 'utf8')).toBe('bundle bytes');
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(calls()[0]).toEqual([
      'machine',
      'exec',
      '--name',
      'abx-1',
      '--user',
      '1000:1000',
      '--stream',
      '--',
      '/bin/cat',
      '--',
      '/tmp/candidate.bundle',
    ]);
  });

  it('rejects a limit that is not a positive integer before running anything', () => {
    const machine = vm();
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => machine.copyFrom('/tmp/x', join(directory, 'x'), limit)).toThrow(
        'A downloaded file must have a positive byte limit.',
      );
    }

    expect(calls()).toEqual([]);
  });

  it('fails without writing when the guest file exceeds the limit', () => {
    const machine = vm();
    reply({ stdout: 'x'.repeat(64) });
    const destination = join(directory, 'big.bundle');
    expect(() => machine.copyFrom('/tmp/big', destination, 16)).toThrow(
      'Machine file download failed or exceeded its byte or time limit.',
    );
    expect(existsSync(destination)).toBe(false);
  });

  it('fails without writing when the guest command fails', () => {
    const machine = vm();
    reply({ code: 1, stdout: 'partial' });
    const destination = join(directory, 'partial.bundle');
    expect(() => machine.copyFrom('/tmp/missing', destination, 1024)).toThrow(
      'Machine file download failed',
    );
    expect(existsSync(destination)).toBe(false);
  });

  it('never overwrites an existing host file', () => {
    const machine = vm();
    reply({ stdout: 'new' });
    const destination = join(directory, 'existing');
    writeFileSync(destination, 'old');
    expect(() => machine.copyFrom('/tmp/x', destination, 1024)).toThrow('EEXIST');
    expect(readFileSync(destination, 'utf8')).toBe('old');
  });
});

describe('smolvm metadata commands', () => {
  beforeEach(() => {
    const server = join(directory, '.local/share/smolvm/server');
    mkdirSync(server, { recursive: true, mode: 0o700 });
    writeFileSync(join(server, 'smolvm.db'), '');
  });

  it('lists machines from the JSON array and rejects anything else', () => {
    installFakeSmolvm();
    process.env.ABX_SMOLVM_STATE_DIR = directory;
    const smolvm = createSmolvm();
    reply({ stdout: '[]' });
    expect(smolvm.list()).toEqual([]);
    reply({ stdout: '{"name":"not-a-list"}' });
    expect(() => smolvm.list()).toThrow('smolvm returned an invalid machine list.');
  });

  it('reports a missing machine as undefined and any other failure as an error', () => {
    installFakeSmolvm();
    process.env.ABX_SMOLVM_STATE_DIR = directory;
    const smolvm = createSmolvm();
    reply({ code: 1, stderr: JSON.stringify({ error: { code: 'NOT_FOUND' } }) });
    expect(smolvm.status('abx-gone')).toBeUndefined();
    reply({ code: 2, stderr: 'database locked' });
    expect(() => smolvm.status('abx-gone')).toThrow(
      'Could not read machine status (exit 2). database locked',
    );
  });

  it('packs and deletes by machine name', () => {
    installFakeSmolvm();
    const smolvm = createSmolvm();
    smolvm.pack('abx-1', '/out/base.smolmachine');
    smolvm.delete('abx-1');
    expect(calls()).toEqual([
      ['pack', 'create', '--from-vm', 'abx-1', '-o', '/out/base.smolmachine'],
      ['machine', 'delete', '--name', 'abx-1', '--force'],
    ]);
  });
});
