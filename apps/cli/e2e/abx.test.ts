import type { SpawnSyncOptionsWithBufferEncoding } from 'node:child_process';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { SUPPORTED_VERSION } from '@agent-box/smolvm';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';

import { selectRecipe } from '../../../packages/images/src/recipe.ts';
import { AGENTS } from '../src/agents.ts';
import { openCliTerminal } from './cli-terminal.ts';
import { SMOLVM, TARGET } from './host.ts';

const BIN = join(import.meta.dirname, '../../../build/abx');

const GIT = '/usr/bin/git';
const PYTHON = '/usr/bin/python3';
const BOX = 'workflow';
const SQUASH_BOX = 'squash-workflow';
const SCRATCH_BOX = 'experiment';
const FORCED_SCRATCH_BOX = 'repo-experiment';
const EMPTY_WORK = [
  'test "$PWD" = /work',
  'test -z "$(ls -A)"',
  'if git rev-parse --is-inside-work-tree 2>/dev/null; then exit 1; fi',
].join('\n');
const recipe = selectRecipe(TARGET, AGENTS);
const AGENT_VERSIONS = recipe.installed.map(
  ({ command, source }) => [command, source.version] as const,
);
const CURSOR_VERSION = AGENT_VERSIONS.find(([agent]) => agent === 'cursor')![1];
const GUEST_KERNEL_ARCH = { arm64: 'aarch64', amd64: 'x86_64' } as const;
const BINARY_STDIN = Buffer.from(Array.from({ length: 128 * 1024 }, (_, index) => index % 256));
const COMMAND_TIMEOUT_MS = 120_000;
// The build installs every pinned agent in sequence, each with its own installation deadline.
const IMAGE_BUILD_TIMEOUT_MS = 30 * 60_000;
const AUTH_VERIFY_TIMEOUT_MS = 10 * 60_000;
const RESIZE_SETTLE_MS = 150;
const SIGNAL_SLEEP = '6173';
const POLL_MS = 100;
const POLL_ATTEMPTS = 100;
const OFFLINE_PROBE = [
  'if timeout 4 getent ahosts example.com; then exit 1; fi',
  'if curl -sS --max-time 3 http://1.1.1.1/; then exit 1; fi',
  'if curl -gsS --max-time 3 "http://[2606:4700:4700::1111]/"; then exit 1; fi',
].join('\n');
const BREAK_STDOUT = [
  'import os, sys',
  'reader, writer = os.pipe()',
  'os.close(reader)',
  'os.dup2(writer, 1)',
  'os.close(writer)',
  'os.execv(sys.argv[1], sys.argv[1:])',
].join('\n');

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-')));
const cwd = join(scratch, 'repo');
const state = join(scratch, 'st');
const tmp = join(scratch, 'tmp');
const home = join(scratch, 'home');
const workspaces = join(home, 'workspaces');
const freshHome = join(scratch, 'fresh-home');
const env = {
  HOME: scratch,
  TMPDIR: tmp,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/opt/homebrew/opt/e2fsprogs/sbin',
  LANG: 'C.UTF-8',
  PASSWORD_STORE_DIR: join(scratch, 'pass'),
  GNUPGHOME: join(scratch, 'gnupg'),
  ABX_HOME: home,
  ABX_SMOLVM: SMOLVM,
  ABX_SMOLVM_STATE_DIR: state,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  TERM: 'xterm-256color',
};

type Status = {
  home: { exists: boolean; layout: number | null };
  backend: { supported: boolean; version: string };
  image: {
    present: boolean;
    template: string | null;
    agents: Array<string>;
    guestArch: string | null;
    artifactDigest: string | null;
  };
  agents: Array<{ name: string; inImage: boolean; ready: boolean }>;
  next: Array<{ argv: Array<string>; needsTerminal: boolean; reason: string }>;
};

let freshStatus: Status;
let builtStatus: Status;
let imageBuildStderr = '';

describe('compiled abx against disposable smolvm machines', () => {
  beforeAll(() => {
    mkdirSync(cwd, { mode: 0o700 });
    mkdirSync(tmp, { mode: 0o700 });
    mkdirSync(env.PASSWORD_STORE_DIR, { mode: 0o700 });
    mkdirSync(env.GNUPGHOME, { mode: 0o700 });
    const uid = process.geteuid?.() ?? 0;
    checkHost(uid);
    process.stdout.write(
      `e2e host=${TARGET.os}/${TARGET.arch} uid=${uid} workspace=${cwd} ` +
        `home=${home} TMPDIR=${tmp} engine=${state}\n`,
    );
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(cwd, 'seed.txt'), 'base\n');
    git(['add', 'seed.txt']);
    git(['-c', 'user.name=QA', '-c', 'user.email=qa@localhost', 'commit', '-qm', 'base']);
    writeFileSync(join(cwd, 'local.txt'), 'host-only\n');
    const fresh = run([BIN, 'status', '--json'], {
      extraEnv: { ABX_HOME: freshHome },
    });
    if (fresh.exitCode !== 0) {
      throw new Error(
        `Expected fresh status to exit 0, got ${String(fresh.exitCode)}: ${output(fresh.stderr)}`,
      );
    }

    freshStatus = parseStatus(output(fresh.stdout));
    if (!freshStatus.backend.supported || freshStatus.backend.version !== SUPPORTED_VERSION) {
      throw new Error('Expected pinned smolvm: ' + output(fresh.stdout));
    }

    const image = run([BIN, 'image', 'build'], { timeout: IMAGE_BUILD_TIMEOUT_MS });
    if (image.exitCode !== 0) {
      throw new Error(
        `Expected image build to exit 0, got ${String(image.exitCode)}: ${output(image.stderr)}`,
      );
    }

    imageBuildStderr = output(image.stderr);
    builtStatus = parseStatus(abx(['status', '--json']));
  }, IMAGE_BUILD_TIMEOUT_MS);

  afterAll(() => {
    const names = existsSync(state) ? machineNames() : [];
    for (const name of names) {
      const removed = run([
        SMOLVM,
        'machine',
        'delete',
        '--state-dir',
        state,
        '--name',
        name,
        '--force',
      ]);
      if (removed.exitCode !== 0) {
        throw new Error(
          `Expected machine delete ${name} to exit 0, got ${String(removed.exitCode)}: ${output(removed.stderr)}`,
        );
      }
    }

    const remaining = existsSync(state) ? machineNames() : [];
    process.stdout.write(`e2e cleanup remaining machines=${remaining.length}\n`);
    if (remaining.length !== 0) {
      throw new Error('Disposable smolvm state still contains machines: ' + remaining.join(', '));
    }

    rmSync(scratch, { recursive: true, force: true });
  }, COMMAND_TIMEOUT_MS);

  it(
    'lists a seeded offline box and preserves argv, stdin and the guest exit status',
    () => {
      const result = run(
        [
          BIN,
          'shell',
          BOX,
          '--net',
          'off',
          '--',
          'sh',
          '-ec',
          'id -u; cat seed.txt; test ! -e local.txt; printf "<%s>" "$@"; cat; exit 37',
          'sh',
          'two words',
          '',
          '🍋',
          '',
        ],
        { stdin: 'stdin bytes\n' },
      );
      expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
        exitCode: 37,
      });
      expect(output(result.stdout)).toBe('1000\nbase\n<two words><><🍋><>stdin bytes\n');
      expect(abx(['ls'])).toContain(BOX);
      expect(abx(['shell', BOX, '--', 'uname', '-m']).trim()).toBe(
        GUEST_KERNEL_ARCH[recipe.guestArch],
      );
      expect(abx(['net', BOX])).toBe('off\n');

      abx(['shell', BOX, '--', 'sh', '-ec', OFFLINE_PROBE]);
      abx(['stop', BOX]);
      abx(['shell', BOX, '--', 'sh', '-ec', OFFLINE_PROBE]);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'streams binary stdin, stdout and stderr and returns 37',
    () => {
      const script = [
        'const fs = require("node:fs");',
        'const input = fs.readFileSync(0);',
        'fs.writeFileSync(1, input);',
        'fs.writeFileSync(2, Buffer.from(input).reverse());',
        'process.exit(37);',
      ].join(' ');
      const result = run([BIN, 'shell', BOX, '--no-tty', '--', 'node', '-e', script], {
        stdin: BINARY_STDIN,
      });
      expect(result.exitCode).toBe(37);
      expect(result.stdout).toEqual(BINARY_STDIN);
      const expectedStderr = Buffer.from(BINARY_STDIN.toReversed());
      expect(result.stderr.subarray(-expectedStderr.length)).toEqual(expectedStderr);
      const prefix = output(result.stderr.subarray(0, -expectedStderr.length));
      expect(
        prefix
          .trim()
          .split('\n')
          .filter(Boolean)
          .every((line) => line.startsWith('abx: ')),
      ).toBe(true);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'keeps scratch guest files across launches and isolates the same name in a nested directory',
    () => {
      const directory = join(scratch, 'outside-git');
      const nested = join(directory, 'nested');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(directory, 'local.txt'), 'host-only\n');

      const create = ['shell', SCRATCH_BOX, '--net', 'off', '--', 'sh', '-ec'];
      abx([...create, EMPTY_WORK + '\nprintf "guest\\n" > experiment.txt'], directory);

      expect(abx(['ls'], directory)).toContain(SCRATCH_BOX);
      expect(abx(['ls'], nested)).toBe('');
      const read = ['shell', '--', 'cat', 'experiment.txt'];
      expect(abx(read, directory)).toBe('guest\n');

      abx(['stop', SCRATCH_BOX], directory);
      abx([...create, EMPTY_WORK], nested);
      abx(['stop', SCRATCH_BOX], nested);
      expect(abx(read, directory)).toBe('guest\n');
      abx(['stop', SCRATCH_BOX], directory);

      expect(readFileSync(join(directory, 'local.txt'), 'utf8')).toBe('host-only\n');
      expect(existsSync(join(directory, 'experiment.txt'))).toBe(false);
      expect(existsSync(join(directory, '.git'))).toBe(false);
      expectScratchReviewErrors(directory);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'selects a separate scratch workspace inside a Git checkout with the global flag',
    () => {
      abx(['codex', FORCED_SCRATCH_BOX, '--no-git', '--net', 'off', '--', '--version']);
      abx(['shell', '--no-git', '--', 'sh', '-ec', EMPTY_WORK]);
      expect(abx(['shell', '--no-git', '--', 'echo', '--no-git'])).toBe('--no-git\n');
      expect(abx(['--no-git', 'ls'])).toContain(FORCED_SCRATCH_BOX);
      expect(abx(['ls'])).not.toContain(FORCED_SCRATCH_BOX);
      expectScratchReviewErrors(cwd, ['--no-git']);
      const listed = decodeJson(abx(['--no-git', 'ls', '--json']));
      expect(readArray(listed, 'boxes')[0]).toMatchObject({
        name: FORCED_SCRATCH_BOX,
        kind: 'scratch',
      });
      abx(['--no-git', 'stop', FORCED_SCRATCH_BOX]);
      abx(['--no-git', 'rm', FORCED_SCRATCH_BOX]);
      expect(abx(['--no-git', 'ls'])).not.toContain(FORCED_SCRATCH_BOX);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'allows exact public DNS and HTTPS in a restricted box',
    () => {
      abx([
        'shell',
        'restricted',
        '--net',
        'restricted',
        '--allow',
        'example.com',
        '--',
        'sh',
        '-ec',
        [
          'getent ahostsv4 example.com',
          'curl -fSs --max-time 12 https://example.com/ >/dev/null',
          '! timeout 4 getent ahosts iana.org',
        ].join('\n'),
      ]);
      expect(abx(['net', 'restricted'])).toBe('restricted example.com\n');
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'hands off only the Antigravity login file between two explicitly profiled boxes',
    () => {
      const ok = (...args: Array<string>): void => {
        const result = invokeAbx(...args);
        expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
          exitCode: 0,
        });
      };
      const directory = '/home/agent/.gemini/antigravity-cli';
      const guest = (box: string, script: string): void =>
        ok('shell', box, '--', 'sh', '-ec', 'cd "$1"; ' + script, 'sh', directory);

      onTestFinished(resetConfig);
      ok('auth', 'set', 'agy', '--provider', 'google', '--mode', 'account');
      ok('agy', 'google-a', '--auth-profile', 'personal', '--', '--version');
      guest('google-a', 'echo fixture > antigravity-oauth-token; touch private-conversation');
      const busy = invokeAbx('agy', 'google-b', '--auth-profile', 'personal', '--', '--version');
      expect(busy.exitCode).toBe(125);
      expect(output(busy.stderr)).toContain('in use');

      ok('stop', 'google-a');
      ok('agy', 'google-b', '--', '--version');
      guest(
        'google-b',
        'test "$(cat antigravity-oauth-token)" = fixture; test ! -e private-conversation; echo changed > antigravity-oauth-token',
      );
      ok('stop', 'google-b');
      ok('agy', 'google-a', '--', '--version');
      guest(
        'google-a',
        'test "$(cat antigravity-oauth-token)" = changed; test -f private-conversation',
      );
      ok('stop', 'google-a');
    },
    COMMAND_TIMEOUT_MS,
  );

  for (const agent of ['codex', 'claude'] as const) {
    it(
      `keeps ${agent} native credentials isolated across local and named boxes`,
      () => {
        const ok = (...args: Array<string>): string => {
          const result = invokeAbx(...args);
          expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
            exitCode: 0,
          });
          return output(result.stdout);
        };
        const codex = agent === 'codex';
        const method = codex ? 'device' : 'login';
        const provider = codex ? 'openai' : 'anthropic';
        const path = codex
          ? '/home/agent/.codex/auth.json'
          : '/home/agent/.claude/.credentials.json';
        const first = agent + '-first';
        const second = agent + '-second';
        const solo = agent + '-solo';
        const guest = (box: string, script: string): string =>
          ok(
            'shell',
            box,
            '--',
            'node',
            '-e',
            'const fs=require("fs"), p=process.argv[1];' + script,
            path,
          );
        const store = (box: string, grant: string): void => {
          const value = syntheticLogin(agent, grant);
          guest(box, 'fs.writeFileSync(p, ' + JSON.stringify(value) + ', {mode:0o600})');
        };

        onTestFinished(resetConfig);
        ok('auth', 'set', agent, '--provider', provider, '--mode', method, '--access', 'global');
        expect(output(invokeAbx(agent, first, '--', '--version').stderr)).toContain(
          '--auth-profile',
        );
        ok(agent, first, '--auth-profile', 'personal', '--', '--version');
        const helpArgs = codex ? ['login', '--help'] : ['auth', 'login', '--help'];
        expect(ok(agent, first, '--', ...helpArgs)).toContain(
          codex ? '--device-auth' : '--claudeai',
        );
        store(first, 'first-grant');
        expect(
          output(invokeAbx(agent, second, '--auth-profile', 'personal', '--', '--version').stderr),
        ).toContain('in use');
        ok('stop', first);
        ok(agent, second, '--auth-profile', 'personal', '--', '--version');
        const received = guest(second, 'process.stdout.write(fs.readFileSync(p))');
        const status = invokeAbx(
          agent,
          second,
          '--',
          ...(codex ? ['login', 'status'] : ['auth', 'status']),
        );
        expect({ exitCode: status.exitCode, stderr: output(status.stderr) }).toMatchObject({
          exitCode: 0,
        });
        const loggedIn = codex
          ? (output(status.stdout) + output(status.stderr)).includes('ChatGPT')
          : readBoolean(decodeJson(output(status.stdout)), 'loggedIn');
        expect(loggedIn).toBe(true);

        expect(received).toContain('first-grant');
        expect(received).not.toContain('privateOnly');
        ok(agent, solo, '--access', 'local', '--', '--version');
        guest(solo, 'if (fs.existsSync(p)) process.exit(1)');
        ok('stop', solo);
        expect(
          output(invokeAbx(agent, second, '--access', 'local', '--', '--version').stderr),
        ).toContain('fixed');
        guest(second, 'fs.renameSync(p,p+".saved"); fs.symlinkSync(p+".saved",p)');
        expect(output(invokeAbx('stop', second).stderr)).toContain('reservation was preserved');
        expect(output(invokeAbx(agent, first, '--', '--version').stderr)).toContain('in use');
        guest(second, 'fs.unlinkSync(p); fs.renameSync(p+".saved",p)');
        store(second, 'renewed');
        ok('stop', second);
        ok(agent, first, '--', '--version');
        const restored = guest(first, 'process.stdout.write(fs.readFileSync(p))');
        expect(restored).toContain('renewed');
        expect(codex || restored.includes('privateOnly')).toBe(true);

        guest(first, 'fs.unlinkSync(p)');
        ok('stop', first);
        ok(agent, second, '--', '--version');
        guest(
          second,
          'if (fs.existsSync(p) && fs.readFileSync(p,"utf8").includes("renewed")) process.exit(1)',
        );
        ok('stop', second);
      },
      COMMAND_TIMEOUT_MS,
    );
  }

  for (const mode of ['api-key', 'oauth-token']) {
    it(
      `verifies the Claude ${mode} through its adapter probe and rejects a placeholder first`,
      () => {
        onTestFinished(resetConfig);
        // A missing pass entry fails only at resolution, after the generic verifier has checked the
        // pinned version, the binding handle, denied egress and Anthropic's rejection of a made-up
        // credential.
        const from = `pass://abx-e2e/missing-${Date.now()}`;
        abx(['auth', 'set', 'claude', '--provider', 'anthropic', '--mode', mode, '--from', from]);
        const result = run([BIN, 'auth', 'verify', 'claude'], { timeout: AUTH_VERIFY_TIMEOUT_MS });
        const stderr = output(result.stderr);
        expect(result.exitCode).not.toBe(0);
        expect(stderr).toContain('Boot a probe machine and reject a placeholder credential');
        expect(stderr).toContain('Resolve the host credential');
        expect(stderr).not.toContain('Could not confirm rejection');
        expect(stderr).not.toContain('Run a live model turn');
        expect(stderr).toContain('The pass provider could not resolve');
        expect(machineNames().filter((name) => name.startsWith('abx-auth-verify-'))).toEqual([]);
        const template = builtStatus.image.template!;
        const receipts = readdirSync(join(home, 'images', template)).filter((name) =>
          name.endsWith('.verified'),
        );
        expect(receipts).toEqual([]);
      },
      AUTH_VERIFY_TIMEOUT_MS,
    );
  }

  for (const [agent, version] of AGENT_VERSIONS) {
    it(
      `starts the pinned ${agent} adapter from an offline template without credentials`,
      () => {
        const box = `${agent}-check`;
        expect(abx([agent, box, '--net', 'off', '--no-tty', '--', '--version'])).toContain(version);
        abx(['stop', box]);
      },
      COMMAND_TIMEOUT_MS,
    );
  }

  it(
    'launches the pinned Cursor adapter through a guest terminal',
    async () => {
      const terminal = openTerminal(['run', 'cursor', 'cursor-check', '--', '--version']);
      try {
        await terminal.waitFor(CURSOR_VERSION);
        expect(await terminal.process.exited).toBe(0);
      } finally {
        terminal.close();
        abx(['stop', 'cursor-check']);
      }
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'lands only a reviewed commit and preserves untracked host files',
    () => {
      const original = git(['rev-parse', 'HEAD']);
      abx([
        'shell',
        BOX,
        '--',
        'sh',
        '-ec',
        'printf "one\n" > landed.txt; git add landed.txt; git commit -qm one',
      ]);
      const broken = run([PYTHON, '-c', BREAK_STDOUT, BIN, 'diff', BOX]);
      expect(broken.exitCode).not.toBe(0);
      expect(output(broken.stderr)).toContain('Could not write the complete Git review');
      expect(run([BIN, 'land', BOX]).exitCode).not.toBe(0);

      const closed = run(['/bin/sh', '-c', 'exec "$@" 2>&-', 'sh', BIN, 'diff', BOX]);
      expect(closed.exitCode).not.toBe(0);
      expect(run([BIN, 'land', BOX]).exitCode).not.toBe(0);

      const redirected = run(['/bin/sh', '-c', 'exec "$@" 2>/dev/null', 'sh', BIN, 'diff', BOX]);
      expect(redirected.exitCode).toBe(0);
      expect(output(redirected.stdout)).toContain('landed.txt');
      expect(abx(['diff', BOX])).toContain('landed.txt');
      expect(git(['rev-parse', 'HEAD'])).toBe(original);

      abx([
        'shell',
        BOX,
        '--',
        'sh',
        '-ec',
        [
          'printf "all:\n\techo historical-only\n" > Makefile',
          'git add Makefile; git commit -qm historical',
          'rm Makefile; printf "two\n" >> landed.txt; git add -A; git commit -qm two',
        ].join('\n'),
      ]);
      const failedReplacement = run([PYTHON, '-c', BREAK_STDOUT, BIN, 'diff', BOX]);
      expect(failedReplacement.exitCode).not.toBe(0);
      const stale = run([BIN, 'land', BOX]);
      expect(stale.exitCode).not.toBe(0);
      expect(git(['rev-parse', 'HEAD'])).toBe(original);

      const stat = abx(['diff', BOX, '--stat']);
      expect(stat).toContain('A Makefile');
      expect(stat).toContain('D Makefile');
      const guarded = run([BIN, 'land', BOX]);
      expect(guarded.exitCode).not.toBe(0);
      expect(output(guarded.stderr)).toContain('Makefile');
      const candidate = abx(['shell', BOX, '--', 'git', 'rev-parse', 'HEAD']).trim();
      abx(['land', BOX, '--allow-executable']);
      expect(git(['rev-parse', 'HEAD'])).toBe(candidate);
      expect(readFileSync(join(cwd, 'landed.txt'), 'utf8')).toBe('one\ntwo\n');
      expect(readFileSync(join(cwd, 'local.txt'), 'utf8')).toBe('host-only\n');
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'stages a reviewed squash without advancing the host branch',
    () => {
      const original = git(['rev-parse', 'HEAD']);
      abx([
        'shell',
        SQUASH_BOX,
        '--net',
        'off',
        '--',
        'sh',
        '-ec',
        'touch squash.txt; git add squash.txt; git commit -qm squash',
      ]);
      expect(abx(['diff', SQUASH_BOX, '--squash'])).toContain('squash.txt');
      const wrongMode = run([BIN, 'land', SQUASH_BOX]);
      expect(wrongMode.exitCode).not.toBe(0);

      expect(abx(['land', SQUASH_BOX, '--squash'])).toContain('Staged the reviewed squash');
      expect(git(['rev-parse', 'HEAD'])).toBe(original);
      expect(git(['diff', '--cached', '--name-only'])).toBe('squash.txt');

      // A landed squash counts as landed, so rm needs no --force once the box is stopped.
      abx(['stop', SQUASH_BOX]);
      abx(['rm', SQUASH_BOX]);
      expect(abx(['ls'])).not.toContain(SQUASH_BOX);

      const unlanded = 'unlanded-work';
      abx([
        'shell',
        unlanded,
        '--net',
        'off',
        '--',
        'sh',
        '-ec',
        'touch unlanded.txt; git add unlanded.txt; git commit -qm unlanded',
      ]);
      const running = run([BIN, 'rm', unlanded]);
      expect(running.exitCode).toBe(1);
      expect(output(running.stderr)).toContain('is running');
      abx(['stop', unlanded]);
      const refused = run([BIN, 'rm', unlanded]);
      expect(refused.exitCode).toBe(1);
      expect(output(refused.stderr)).toContain('never landed');
      abx(['rm', unlanded, '--force']);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'hands off the same PID and reattaches to the same process',
    async () => {
      const first = openTerminal();
      let guestPid: string;
      try {
        await first.waitFor('$ ');
        first.terminal.write('abx_marker=kept; printf \'READY%s:%s\\n\' shell "$$"\n');
        const ready = await first.waitForMatch(/READYshell:(\d+)\r?\n/u);
        guestPid = ready[1]!;
        const pid = first.process.pid;
        const processRow = run(['/bin/ps', '-p', String(pid), '-o', 'pid=,pgid=,tty=']);
        expect(processRow.exitCode).toBe(0);
        const [observedPid, group, tty] = output(processRow.stdout).trim().split(/\s+/u);
        expect(observedPid).toBe(String(pid));
        expect(group).toBe(String(pid));
        expect(tty).toMatch(/^(?:pts\/\d+|ttys\d+|s\d+)$/u);
        const executable =
          TARGET.os === 'linux'
            ? readlinkSync(`/proc/${pid}/exe`)
            : output(run(['/bin/ps', '-p', String(pid), '-o', 'comm=']).stdout).trim();
        expect(executable).toMatch(/smolvm(?:-bin)?$/u);
        process.stdout.write(
          `e2e PTY handoff pid=${pid} group=${group} tty=${tty} guest=${guestPid}\n`,
        );

        first.terminal.write('\u001c');
        await first.waitFor('detached');
        expect(await first.process.exited).toBe(0);
      } finally {
        first.close();
      }

      const second = openTerminal();
      try {
        await second.waitFor('Reattaching to process');
        await delay(RESIZE_SETTLE_MS);
        second.terminal.write('printf \'MARK=%s:%s\\n\' "$abx_marker" "$$"\n');
        await second.waitFor(`MARK=kept:${guestPid}`);
        process.stdout.write('e2e PTY reattach preserved the guest PID and shell variable\n');
        second.terminal.write('exit\n');
        expect(await second.process.exited).toBe(0);
      } finally {
        second.close();
      }
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'forwards two kernel-generated terminal resizes into the guest',
    () => {
      const helper = join(import.meta.dirname, 'pty-smoke.py');
      const result = run([PYTHON, helper, BIN, BOX]);
      expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
        exitCode: 0,
      });
      process.stdout.write(output(result.stdout));
    },
    COMMAND_TIMEOUT_MS,
  );

  it('reports readiness on a fresh home and after the image build', () => {
    expect(freshStatus.home).toMatchObject({ exists: false, layout: null });
    expect(freshStatus.backend.supported).toBe(true);
    expect(freshStatus.image).toMatchObject({
      present: false,
      template: null,
      agents: [],
    });
    expect(freshStatus.next[0]).toMatchObject({
      argv: ['abx', 'image', 'build'],
      needsTerminal: false,
    });
    expect(freshStatus.image).toMatchObject({
      present: false,
      guestArch: null,
      artifactDigest: null,
    });
    expect(existsSync(freshHome)).toBe(false);

    const agents: Array<string> = AGENT_VERSIONS.map(([agent]) => agent);
    expect(builtStatus.home.exists).toBe(true);
    expect(builtStatus.image).toMatchObject({
      present: true,
      guestArch: recipe.guestArch,
      artifactDigest: recipe.artifactDigest,
    });
    expect(typeof builtStatus.image.template).toBe('string');
    expect(builtStatus.image.agents.toSorted()).toEqual(agents.toSorted());
    for (const agent of builtStatus.agents) {
      expect(agent).toMatchObject({ inImage: true, ready: false });
    }

    expect(builtStatus.next.length).toBeGreaterThan(0);
    for (const step of builtStatus.next) {
      expect(step.argv.slice(0, 3)).toEqual(['abx', 'auth', 'set']);
      expect(agents).toContain(step.argv[3] ?? '');
      expect(step.needsTerminal).toBe(true);
    }
  });

  it('prints one progress line per step on a redirected stderr', () => {
    const lines = imageBuildStderr.trim().split('\n');
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      expect(line.startsWith('abx: ')).toBe(true);
    }

    expect(lines).toContain('abx: Publish image');
  });

  it(
    'refuses to create a box with --no-create or ABX_JSON=1 and writes no marker',
    () => {
      const directory = join(scratch, 'no-create-repo');
      mkdirSync(directory);
      git(['init', '-q', '-b', 'main'], directory);
      git(
        [
          '-c',
          'user.name=QA',
          '-c',
          'user.email=qa@localhost',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'base',
        ],
        directory,
      );
      const machines = machineNames();
      const marker = join(directory, '.git', 'abx', 'workspace.json');

      const refused = run([BIN, 'shell', 'never', '--no-create', '--', 'true'], { directory });
      expect(refused.exitCode).toBe(125);
      expect(output(refused.stdout)).toBe('');
      expect(output(refused.stderr)).toContain('--create');

      const json = run([BIN, 'shell', 'never', '--', 'true'], {
        directory,
        extraEnv: { ABX_JSON: '1' },
      });
      expect(json.exitCode).toBe(125);
      expect(output(json.stdout)).toBe('');
      expect(envelope(json)).toMatchObject({
        code: 'no-box',
        retryable: false,
      });

      expect(existsSync(marker)).toBe(false);
      expect(abx(['ls'], directory)).toBe('');
      expect(machineNames()).toEqual(machines);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'reports failures as a JSON envelope on the last stderr line',
    () => {
      for (const extraEnv of [{}, { ABX_JSON: '1' }]) {
        const args = 'ABX_JSON' in extraEnv ? ['net', 'missing'] : ['net', 'missing', '--json'];
        const result = run([BIN, ...args], { extraEnv });
        expect(result.exitCode).toBe(1);
        expect(output(result.stdout)).toBe('');
        expect(envelope(result)).toMatchObject({
          code: 'no-box',
          message: expect.any(String),
          retryable: false,
        });
      }
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'accepts repeated creation options and rejects a different network with fixed-option',
    () => {
      abx(['shell', BOX, '--net', 'off', '--', 'true']);
      const changed = run(
        [BIN, 'shell', BOX, '--net', 'restricted', '--allow', 'example.com', '--', 'true'],
        { extraEnv: { ABX_JSON: '1' } },
      );
      expect(changed.exitCode).toBe(125);
      expect(envelope(changed)).toMatchObject({ code: 'fixed-option' });
      expect(abx(['net', BOX])).toBe('off\n');
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'exits 125 when abx fails a one-shot launch and passes the guest status through',
    () => {
      const missing = run([BIN, 'shell', 'not-a-box', '--no-create', '--', 'true']);
      expect(missing.exitCode).toBe(125);
      const guest = run([BIN, 'shell', BOX, '--', 'sh', '-c', 'exit 3']);
      expect({ exitCode: guest.exitCode, stderr: output(guest.stderr) }).toMatchObject({
        exitCode: 3,
      });
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'relays SIGTERM to a one-shot guest command and exits 143',
    async () => {
      const child = spawn(
        BIN,
        ['shell', BOX, '--', 'sh', '-c', `echo started; exec sleep ${SIGNAL_SLEEP}`],
        { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      try {
        let seen = '';
        await new Promise<void>((resolve) => {
          const onData = (chunk: Buffer) => {
            seen += chunk.toString('utf8');
            if (seen.includes('started')) {
              child.stdout.off('data', onData);
              resolve();
            }
          };
          child.stdout.on('data', onData);
          child.stdout.once('end', resolve);
        });

        expect(seen).toContain('started');
        child.kill('SIGTERM');
        expect(await exited).toBe(143);
        expect(child.signalCode).toBeNull();
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }

      await poll(() => run(['/usr/bin/pgrep', '-f', `sleep ${SIGNAL_SLEEP}`]).exitCode === 1);
      const guest = run([BIN, 'shell', BOX, '--', 'pgrep', '-x', 'sleep']);
      expect({ exitCode: guest.exitCode, stdout: output(guest.stdout) }).toMatchObject({
        exitCode: 1,
      });
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'lists live and ended terminal sessions with ls --sessions --json',
    async () => {
      type SessionEntry = {
        name: unknown;
        program: unknown;
        conversation: unknown;
        conversationState: unknown;
        running: unknown;
      };
      const sessions = (): Array<SessionEntry> | null => {
        const listed = decodeJson(abx(['ls', BOX, '--sessions', '--json']));
        const firstBox = readArray(listed, 'boxes')[0];
        if (!isRecord(firstBox)) {
          throw new Error('Expected first box entry in ls --sessions --json.');
        }

        if (firstBox.sessions === null) {
          return null;
        }

        return readArray(firstBox, 'sessions').map((entry) => {
          if (!isRecord(entry)) {
            throw new Error('Expected session entry to be an object.');
          }

          return {
            name: entry.name,
            program: entry.program,
            conversation: entry.conversation,
            conversationState: entry.conversationState,
            running: entry.running,
          };
        });
      };
      const terminal = openTerminal(['shell', BOX, '-s', 'live-check']);
      try {
        await terminal.waitFor('$ ');
        const live = sessions()?.find((session) => session.name === 'live-check');
        expect(live).toMatchObject({
          program: 'shell',
          conversation: expect.any(String),
          conversationState: expect.stringMatching(/^(pending|confirmed)$/u),
          running: true,
        });
        terminal.terminal.write('exit\n');
        expect(await terminal.process.exited).toBe(0);
      } finally {
        terminal.close();
      }

      const ended = sessions()?.find((session) => session.name === 'live-check');
      expect(ended?.running).toBe(false);
      abx(['stop', BOX]);
      expect(sessions()).toBeNull();
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'stops and removes a box idempotently with JSON reports',
    () => {
      const box = 'idempotent';
      abx(['shell', box, '--net', 'off', '--', 'true']);
      const first = decodeJson(abx(['stop', box, '--json']));
      expect(first).toEqual({
        results: [{ name: box, id: expect.any(String), result: 'stopped' }],
        failed: [],
      });
      const firstResult = readArray(first, 'results')[0];
      const firstId = readString(firstResult, 'id');
      const second = decodeJson(abx(['stop', box, '--json']));
      expect(readArray(second, 'results')[0]).toMatchObject({
        name: box,
        result: 'already-stopped',
      });

      const removed = decodeJson(abx(['rm', box, '--json']));
      expect(removed).toEqual({
        removed: [
          {
            name: box,
            id: firstId,
            archive: expect.any(String),
            transcripts: expect.any(String),
            machine: 'deleted',
          },
        ],
        absent: [],
        failed: [],
      });
      const removedEntry = readArray(removed, 'removed')[0];
      const archivePath = readString(removedEntry, 'archive');
      expect(existsSync(archivePath)).toBe(true);
      expect(machineNames()).not.toContain('abx-' + firstId);

      expect(decodeJson(abx(['rm', box, '--if-exists', '--json']))).toEqual({
        removed: [],
        absent: [box],
        failed: [],
      });
      expect(decodeJson(abx(['stop', box, '--if-exists', '--json']))).toEqual({
        results: [{ name: box, id: null, result: 'absent' }],
        failed: [],
      });
      const again = run([BIN, 'rm', box, '--json']);
      expect(again.exitCode).toBe(1);
      expect(output(again.stdout)).toBe('');
      expect(envelope(again)).toMatchObject({ code: 'no-box' });
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'archives the box directory with its transcripts and deletes the machine on rm',
    () => {
      const box = 'archived';
      abx(['shell', box, '--net', 'off', '--', 'sh', '-ec', 'echo kept > /abx/transcripts/note']);
      const workspace = currentWorkspace(cwd);
      const live = boxDirectory(join(workspace, 'boxes'), box);
      const id = readString(decodeJson(readFileSync(join(live, 'box.json'), 'utf8')), 'id');
      expect(machineNames()).toContain('abx-' + id);

      abx(['stop', box]);
      abx(['rm', box]);
      expect(existsSync(live)).toBe(false);
      expect(machineNames()).not.toContain('abx-' + id);
      const archived = join(workspace, 'archive', live.slice(live.lastIndexOf('/') + 1));
      expect(readString(decodeJson(readFileSync(join(archived, 'box.json'), 'utf8')), 'id')).toBe(
        id,
      );
      expect(readFileSync(join(archived, 'transcripts', 'note'), 'utf8')).toBe('kept\n');
      expect(existsSync(join(archived, 'staging.git'))).toBe(false);
      expect(abx(['ls'])).not.toContain(box);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'keeps the boxes of a scratch folder after the folder moves',
    () => {
      const box = 'moved';
      const before = join(scratch, 'scratch-before');
      const after = join(scratch, 'scratch-after');
      mkdirSync(before);
      abx(['shell', box, '--net', 'off', '--', 'sh', '-ec', 'echo guest > moved.txt'], before);
      abx(['stop', box], before);

      renameSync(before, after);
      expect(abx(['ls'], after)).toContain(box);
      expect(abx(['shell', box, '--', 'cat', 'moved.txt'], after)).toBe('guest\n');
      abx(['stop', box], after);
      const workspace = decodeJson(abx(['workspace', '--json'], after));
      expect(workspace).toMatchObject({
        kind: 'scratch',
        folder: after,
        recordedPath: after,
      });
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    'links a Git checkout back to its workspace after the marker is lost',
    () => {
      const id = readString(decodeJson(abx(['workspace', '--json'])), 'id');
      rmSync(join(cwd, '.git', 'abx', 'workspace.json'));
      expect(abx(['ls'])).not.toContain(BOX);

      const other = join(scratch, 'unrelated');
      mkdirSync(other);
      git(['init', '-q', '-b', 'main'], other);
      writeFileSync(join(other, 'other.txt'), 'other\n');
      git(['add', 'other.txt'], other);
      git(['-c', 'user.name=QA', '-c', 'user.email=qa@localhost', 'commit', '-qm', 'other'], other);
      const refused = run([BIN, 'workspace', 'link', id, '--force'], {
        directory: other,
      });
      expect(refused.exitCode).toBe(1);
      expect(output(refused.stderr)).toContain('commit');

      abx(['workspace', 'link', id.slice(0, 8)]);
      expect(abx(['ls'])).toContain(BOX);
      expect(readString(decodeJson(abx(['workspace', '--json'])), 'id')).toBe(id);
    },
    COMMAND_TIMEOUT_MS,
  );
});

/**
 * Verifies the host can run the full suite before any machine is created.
 */
function checkHost(uid: number): void {
  if (uid <= 0 || uid === 1000) {
    throw new Error('Run the e2e suite as a nonroot account other than uid 1000');
  }

  if (TARGET.os === 'linux') {
    if (!statSync('/dev/kvm').isCharacterDevice()) {
      throw new Error('/dev/kvm is not a character device');
    }

    accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
  }
}

const run = (
  argv: Array<string>,
  {
    timeout = COMMAND_TIMEOUT_MS,
    stdin,
    directory = cwd,
    extraEnv = {},
  }: {
    timeout?: number;
    stdin?: string | Uint8Array;
    directory?: string;
    extraEnv?: Record<string, string>;
  } = {},
) => {
  const [command, ...args] = argv;
  const options: SpawnSyncOptionsWithBufferEncoding = {
    cwd: directory,
    env: { ...env, ...extraEnv },
    timeout,
    killSignal: 'SIGKILL',
  };
  if (stdin !== undefined) {
    options.input = stdin;
  }

  const result = spawnSync(command!, args, options);
  if (result.error) {
    throw result.error;
  }

  return {
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const invokeAbx = (...args: Array<string>) => run([BIN, ...args]);

const output = (bytes: Uint8Array): string => Buffer.from(bytes).toString('utf8');

const abx = (args: Array<string>, directory = cwd): string => {
  const result = run([BIN, ...args], { directory });
  expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
    exitCode: 0,
  });
  return output(result.stdout);
};

function expectScratchReviewErrors(directory: string, prefix: Array<string> = []): void {
  for (const command of ['diff', 'land']) {
    const result = run([BIN, ...prefix, command], { directory });
    expect(result.exitCode).toBe(1);
    expect(output(result.stderr)).toContain(`abx ${command} needs a Git`);
  }
}

type ErrorEnvelope = {
  code: unknown;
  message: unknown;
  retryable: unknown;
};

// The JSON error envelope is the last line on stderr.
const envelope = (result: { stderr: Uint8Array }): ErrorEnvelope => {
  const lines = output(result.stderr).trim().split('\n');
  const root = decodeJson(lines.at(-1)!);
  if (!isRecord(root) || !isRecord(root.error)) {
    throw new Error('Expected error envelope object.');
  }

  return {
    code: root.error.code,
    message: root.error.message,
    retryable: root.error.retryable,
  };
};

const poll = async (done: () => boolean, remaining = POLL_ATTEMPTS): Promise<void> => {
  if (done() || remaining <= 0) {
    expect(done()).toBe(true);
    return;
  }

  await delay(POLL_MS);
  await poll(done, remaining - 1);
};

const git = (args: Array<string>, directory = cwd): string => {
  const result = run([GIT, ...args], { directory });
  expect({ exitCode: result.exitCode, stderr: output(result.stderr) }).toMatchObject({
    exitCode: 0,
  });
  return output(result.stdout).trim();
};

// Only the agent login tests write the config, and each starts from none.
const resetConfig = (): void => rmSync(join(home, 'config.toml'), { force: true });

const currentWorkspace = (directory: string): string => {
  const workspace = readString(decodeJson(abx(['workspace', '--json'], directory)), 'directory');
  expect(workspace.startsWith(workspaces + '/')).toBe(true);
  return workspace;
};

// A box directory is `<name>-<id8>`; the suffix is always 9 characters.
const boxDirectory = (boxes: string, name: string): string => {
  const matches = readdirSync(boxes).filter(
    (entry) => entry.length === name.length + 9 && entry.startsWith(name + '-'),
  );
  expect(matches).toHaveLength(1);
  return join(boxes, matches[0]!);
};

const machineNames = (): Array<string> => {
  const names = run([SMOLVM, 'machine', 'ls', '--state-dir', state, '-q']);
  expect({ exitCode: names.exitCode, stderr: output(names.stderr) }).toMatchObject({
    exitCode: 0,
  });
  return output(names.stdout).trim().split('\n').filter(Boolean);
};

const openTerminal = (args = ['shell', BOX, '-s', 'pty-test']) =>
  openCliTerminal([BIN, ...args], cwd, env);

const base64UrlJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

// Native status commands parse the stored identity locally. No token here authenticates to a service.
const syntheticLogin = (agent: 'codex' | 'claude', grant: string): string => {
  const refresh = 'synthetic-refresh-' + grant;
  if (agent === 'claude') {
    return JSON.stringify({
      claudeAiOauth: {
        accessToken: grant,
        refreshToken: refresh,
        expiresAt: 2_100_000_000_000,
        scopes: ['user:inference', 'user:profile'],
        subscriptionType: 'max',
      },
      mcpOAuth: { privateOnly: true },
    });
  }

  const claims = {
    iss: 'synthetic',
    exp: 2_100_000_000,
    email: 'qa@example.invalid',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'synthetic-workspace',
      chatgpt_plan_type: 'free',
    },
  };
  const jwt = [base64UrlJson({ alg: 'none' }), base64UrlJson(claims), 'fixture'].join('.');
  return JSON.stringify({
    auth_mode: 'chatgpt',
    last_refresh: new Date().toISOString(),
    tokens: {
      access_token: jwt,
      id_token: jwt,
      refresh_token: refresh,
      account_id: 'synthetic-workspace',
    },
  });
};

const readArray = (value: unknown, key: string): Array<unknown> => {
  if (!isRecord(value) || !Array.isArray(value[key])) {
    throw new Error(`Expected ${key} to be an array.`);
  }

  return value[key];
};

const readStringOrNull = (value: unknown, key: string): string | null => {
  if (isRecord(value) && value[key] === null) {
    return null;
  }

  return readString(value, key);
};

const readString = (value: unknown, key: string): string => {
  if (!isRecord(value) || typeof value[key] !== 'string') {
    throw new Error(`Expected ${key} to be a string.`);
  }

  return value[key];
};

const readBoolean = (value: unknown, key: string): boolean => {
  if (!isRecord(value) || typeof value[key] !== 'boolean') {
    throw new Error(`Expected ${key} to be a boolean.`);
  }

  return value[key];
};

const readStringArray = (value: unknown, key: string): Array<string> =>
  readArray(value, key).map((item) => {
    if (typeof item !== 'string') {
      throw new Error(`Expected ${key} entries to be strings.`);
    }

    return item;
  });

const parseStatus = (text: string): Status => {
  const root = decodeJson(text);
  if (!isRecord(root) || !isRecord(root.home) || !isRecord(root.backend) || !isRecord(root.image)) {
    throw new Error('Expected status JSON object.');
  }

  const layout = root.home.layout;
  if (layout !== null && typeof layout !== 'number') {
    throw new Error('Expected home.layout to be a number or null.');
  }

  const template = root.image.template;
  if (template !== null && typeof template !== 'string') {
    throw new Error('Expected image.template to be a string or null.');
  }

  return {
    home: { exists: readBoolean(root.home, 'exists'), layout },
    backend: {
      supported: readBoolean(root.backend, 'supported'),
      version: readString(root.backend, 'version'),
    },
    image: {
      present: readBoolean(root.image, 'present'),
      template,
      agents: readStringArray(root.image, 'agents'),
      guestArch: readStringOrNull(root.image, 'guestArch'),
      artifactDigest: readStringOrNull(root.image, 'artifactDigest'),
    },
    agents: readArray(root, 'agents').map((entry) => ({
      name: readString(entry, 'name'),
      inImage: readBoolean(entry, 'inImage'),
      ready: readBoolean(entry, 'ready'),
    })),
    next: readArray(root, 'next').map((entry) => ({
      argv: readStringArray(entry, 'argv'),
      needsTerminal: readBoolean(entry, 'needsTerminal'),
      reason: readString(entry, 'reason'),
    })),
  };
};
