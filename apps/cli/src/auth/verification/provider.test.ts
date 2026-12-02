import type { BackendIdentity } from '@agent-box/smolvm';
import type { FakeSmolvm, FakeStatus, FakeVm } from '@agent-box/smolvm/testing';

import { bindsCredential } from '@agent-box/agent-api';
import { selectedMode } from '@agent-box/auth';
import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';
import { PINNED_BACKEND } from '@agent-box/smolvm';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:child_process', { spy: true });
vi.mock('../../boxes/backend.ts', { spy: true });
vi.mock('../config.ts', { spy: true });
vi.mock('../host-login/profiles.ts', { spy: true });
vi.mock('./machine-scope.ts', () => ({ machineScope: () => 'a'.repeat(64) }));
import { detectHostTarget } from '@agent-box/host-platform';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Lock } from '../../lock.ts';
import type { VerificationHost } from './provider.ts';

import { getAgent } from '../../agents.ts';
import { runCli } from '../../app.ts';
import * as engines from '../../boxes/backend.ts';
import { parseJsonOutput } from '../../commands/json.fixture.ts';
import { assertLockLocation, LOCK } from '../../lock.fixture.ts';
import { fixturePlatform } from '../../platform/platform.fixture.ts';
import * as authConfig from '../config.ts';
import * as profiles from '../host-login/profiles.ts';
import * as machineIdentity from './machine-scope.ts';
import { hasAuthEvidence, verifyProvider } from './provider.ts';
import { authReceipt } from './receipt.ts';
import { withTemplateAuthLock } from './template-lock.ts';

const TEMPLATE = 'template-Zz1234';
const BOX_HOME = '/home/agent';
const OWNERSHIP = 'agent-box.auth-verification';
const SOURCE = 'host-login://codex/work/account-one';
const ENTRY = { agent: 'codex' as const, provider: 'openai', mode: 'device', from: SOURCE };
const CONFIG = { agents: [ENTRY], github: [] };
const CODEX = getAgent('codex')!;
const MODE = selectedMode(ENTRY, CODEX);
if (!bindsCredential(MODE)) {
  throw new Error('The Codex fixture must select a host credential mode.');
}

const { env: ENV, host: ENDPOINT, name: BINDING } = MODE.credential;
const STREAM = [
  '{"type":"thread.started","thread_id":"fixture"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"ABX_AUTH_OK"}}',
  '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
].join('\n');

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'abx-auth-generic-')));
  const root = join(home, 'images');
  mkdirSync(join(root, TEMPLATE), { recursive: true });
  const content = 'offline template for a mock test';
  writeFileSync(join(root, TEMPLATE, 'base.smolmachine'), content);
  nativeImage(home, MAC);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('renewable provider verification', () => {
  it('requires live replacement, separate revocation and success on the sibling box', () => {
    const f = fixture();
    const linux = { ...f.host, target: detectHostTarget('linux', 'arm64') };
    // A version-one record has no artifact digest, so no current pin can accept it.
    writeFileSync(
      join(home, 'images/current.json'),
      JSON.stringify({
        version: 1,
        directory: TEMPLATE,
        digest: DIGEST,
        selection: '@openai/codex@0.173.0',
      }),
    );
    expect(() => verifyProvider(linux, CODEX, { config: CONFIG, resolve: f.resolve })).toThrow(
      'does not match the pinned guest artifacts',
    );
    expect(f.resolves).toEqual([]);
    nativeImage(home, MAC);

    verifyProvider(f.host, CODEX, { config: CONFIG, resolve: f.resolve });
    expect(f.resolves).toEqual([false, true]);
    expect(f.removed.length).toBe(1);
    expect(f.successes).toEqual(['first', 'first', 'second', 'second', 'second']);
    expect(hasAuthEvidence(f.host, TEMPLATE, CODEX, MODE)).toBe(true);
    expect(
      hasAuthEvidence(
        f.host,
        TEMPLATE,
        CODEX,
        selectedMode({ ...ENTRY, mode: 'api-key', from: 'pass://openai/key' }, CODEX),
      ),
    ).toBe(false);
    expect(f.machines.size).toBe(0);
  });

  it.each([
    ['arm64', 'b883a8cdb10a1791208c36c9db2dbc6dd72b604b5f7aae40b54c736eb8748222'],
    ['x64', '033ffd2a8a538a715ceaeff5d2b8b52e00537aa0cce0f5e53aadb41ba3a6f4ad'],
  ])('resolves both private grants for a matching Linux %s template', (arch, artifactDigest) => {
    const target = detectHostTarget('linux', arch);
    const fixtureHost = fixture();
    const digest = createHash('sha256').update('offline template for a mock test').digest('hex');
    writeFileSync(
      join(home, 'images/current.json'),
      JSON.stringify({
        version: 2,
        directory: TEMPLATE,
        digest,
        selection: '@openai/codex@0.173.0',
        guestArch: target.guestArch,
        artifactDigest,
      }),
    );
    const config = vi.spyOn(authConfig, 'readAuthConfig').mockReturnValue(CONFIG);
    const resolve = vi.spyOn(profiles, 'resolveHostProfile').mockImplementation(({ refresh }) => ({
      token: refresh ? 'second' : 'first',
      expiresAt: Date.now() + 600_000,
    }));
    try {
      verifyProvider({ ...fixtureHost.host, target }, CODEX);
      expect(resolve.mock.calls.map(([options]) => [options.target, options.refresh])).toEqual([
        [target, false],
        [target, true],
      ]);
      expect(hasAuthEvidence({ ...fixtureHost.host, target }, TEMPLATE, CODEX, MODE)).toBe(true);
      expect(fixtureHost.machines.size).toBe(0);
    } finally {
      resolve.mockRestore();
      config.mockRestore();
    }
  });

  it('resolves no token if a dummy request fails for an unrelated reason', () => {
    const f = fixture('timeout');
    expect(() => verifyProvider(f.host, CODEX, { config: CONFIG, resolve: f.resolve })).toThrow(
      'confirm rejection',
    );
    expect(f.resolves).toEqual([]);
    expect(f.machines.size).toBe(0);
    expect(hasAuthEvidence(f.host, TEMPLATE, CODEX, MODE)).toBe(false);
  });

  it('refuses a receipt when the host cannot demonstrate a distinct renewed bearer', () => {
    const f = fixture();
    expect(() =>
      verifyProvider(f.host, CODEX, { config: CONFIG, resolve: () => ({ [ENV]: 'first' }) }),
    ).toThrow('same bearer');
    expect(f.machines.size).toBe(0);
    expect(hasAuthEvidence(f.host, TEMPLATE, CODEX, MODE)).toBe(false);
  });

  it.each([
    { label: 'Darwin', os: 'darwin' },
    { label: 'Linux', os: 'linux' },
  ])(
    'uses $label sleep with an explicit environment while waiting for native renewal',
    ({ os }) => {
      const f = fixture();
      const target = detectHostTarget(os, 'arm64');
      if (os === 'linux') {
        nativeImage(home, target);
      }

      const host = { ...f.host, target };
      const config = vi.spyOn(authConfig, 'readAuthConfig').mockReturnValue(CONFIG);
      const refresh = vi.spyOn(profiles, 'refreshesOnDemand').mockReturnValue(false);
      const now = Date.UTC(2026, 0, 1);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const grant = vi.spyOn(profiles, 'resolveHostProfile').mockReturnValue({
        token: 'first',
        expiresAt: now + 600_000,
      });
      const digest = createHash('sha256').update('offline template for a mock test').digest('hex');
      const pack = join(home, 'images', TEMPLATE, 'base.smolmachine');
      const interrupted = { pid: 0, output: [], stdout: '', stderr: '', status: 1, signal: null };
      const spawn = vi
        .spyOn(childProcess, 'spawnSync')
        .mockReturnValueOnce({ ...interrupted, stdout: `${digest}  ${pack}\n`, status: 0 })
        .mockReturnValue(interrupted);
      try {
        expect(() => verifyProvider(host, CODEX)).toThrow('Interrupted while waiting');
        expect(spawn.mock.calls.slice(1)).toEqual([
          ['/bin/sleep', ['30'], { cwd: '/', env: {}, stdio: 'ignore' }],
        ]);
        expect(f.machines.size).toBe(0);
      } finally {
        spawn.mockRestore();
        grant.mockRestore();
        clock.mockRestore();
        refresh.mockRestore();
        config.mockRestore();
      }
    },
  );
});

const NATIVE = { lock: LOCK, replace: () => 0, spawnWorker: () => 0 };
const MAC = detectHostTarget('darwin', 'aarch64');
const LINUX_ARM = detectHostTarget('linux', 'arm64');
const LINUX_X64 = detectHostTarget('linux', 'x86_64');
const CODEX_IMAGE = 'offline template for a mock test';
const DIGEST = createHash('sha256').update(CODEX_IMAGE).digest('hex');
/**
 * The digest-only slot that smolvm 1.37.0 Mac hosts wrote before scoped receipts.
 */
const LEGACY_RECEIPT =
  'auth-97622fdd4cb37bbd8e46d0566f6d2d465a4375fea12180984d27528a9241e87c.verified';

function nativeImage(directory: string, target = LINUX_ARM, id = TEMPLATE): void {
  const artifactDigest =
    target.arch === 'arm64'
      ? 'b883a8cdb10a1791208c36c9db2dbc6dd72b604b5f7aae40b54c736eb8748222'
      : '033ffd2a8a538a715ceaeff5d2b8b52e00537aa0cce0f5e53aadb41ba3a6f4ad';
  writeFileSync(
    join(directory, 'images/current.json'),
    JSON.stringify({
      version: 2,
      directory: id,
      digest: DIGEST,
      selection: '@openai/codex@0.173.0',
      guestArch: target.guestArch,
      artifactDigest,
    }),
  );
}

function commandPlatform(target: typeof MAC, identity: BackendIdentity | undefined) {
  return fixturePlatform(target.os, target.arch, 1500, {
    backend: () => ({
      binary: '/fixture/smolvm',
      version: identity?.version ?? null,
      supported: identity !== undefined,
      identity,
    }),
  });
}

function expectStatus(target: typeof MAC, status: string, identity = PINNED_BACKEND): void {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const platform = commandPlatform(target, identity);
  const mode = { provider: 'openai', mode: 'device', access: 'masked', status };
  const agent = { name: 'codex', modes: expect.arrayContaining([expect.objectContaining(mode)]) };
  try {
    expect(runCli(['auth', 'status', 'codex', '--json'], NATIVE, platform)).toBe(0);
    expect(parseJsonOutput(String(log.mock.lastCall?.[0]))).toMatchObject({ agents: [agent] });
    expect(runCli(['status', '--json'], NATIVE, platform)).toBe(0);
    expect(parseJsonOutput(String(log.mock.lastCall?.[0]))).toMatchObject({
      agents: expect.arrayContaining([
        expect.objectContaining({ name: 'codex', auth: expect.objectContaining(agent) }),
      ]),
    });
  } finally {
    log.mockRestore();
  }
}

describe('auth commands on scoped verification evidence', () => {
  beforeEach(() => {
    vi.stubEnv('ABX_HOME', home);
    writeFileSync(join(home, 'layout.json'), '{"layout":2}\n', { mode: 0o600 });
    authConfig.writeAuthConfig(CONFIG, join(home, 'config.toml'));
    vi.spyOn(profiles, 'resolveHostProfile').mockImplementation(({ refresh }) => ({
      token: refresh ? 'second' : 'first',
      expiresAt: Date.now() + 600_000,
    }));
    vi.spyOn(engines, 'openSmolvm').mockReturnValue(fixture().host.backend);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['Darwin to Linux', MAC, LINUX_ARM],
    ['Linux to Darwin', LINUX_ARM, MAC],
    ['Linux arm64 to x64', LINUX_ARM, LINUX_X64],
  ] as const)(
    'requires a successful target probe after copying the whole home from %s',
    (_label, source, target) => {
      nativeImage(home, source);
      expect(
        runCli(['auth', 'verify', 'codex'], NATIVE, commandPlatform(source, PINNED_BACKEND)),
      ).toBe(0);
      expectStatus(source, 'verified');
      const copy = realpathSync(mkdtempSync(join(tmpdir(), 'abx-receipt-copy-')));
      try {
        childProcess.execFileSync('/bin/cp', ['-Rp', home + '/.', copy]);
        vi.stubEnv('ABX_HOME', copy);
        expectStatus(target, 'unverified');
        expect(
          hasAuthEvidence(
            { home: copy, target, backend: { identity: PINNED_BACKEND } },
            TEMPLATE,
            CODEX,
            MODE,
          ),
        ).toBe(false);
        nativeImage(copy, target);
        expectStatus(target, 'unverified');
        const verifyTarget = () =>
          runCli(['auth', 'verify', 'codex'], NATIVE, commandPlatform(target, PINNED_BACKEND));
        vi.mocked(engines.openSmolvm).mockReturnValue(fixture('timeout').host.backend);
        expect(verifyTarget).toThrow('confirm rejection');
        expectStatus(target, 'unverified');
        expect(
          hasAuthEvidence(
            { home: copy, target: source, backend: { identity: PINNED_BACKEND } },
            TEMPLATE,
            CODEX,
            MODE,
          ),
        ).toBe(true);
        vi.mocked(engines.openSmolvm).mockReturnValue(fixture().host.backend);
        expect(verifyTarget()).toBe(0);
        expectStatus(target, 'verified');
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    },
  );

  it('ignores historical receipts and removes the previous slot before probing', () => {
    const host = { home, target: MAC, backend: { identity: PINNED_BACKEND } };
    const { path, previousPath } = authReceipt(host, TEMPLATE, CODEX, MODE);
    expect(previousPath).not.toBe(join(home, 'images', TEMPLATE, LEGACY_RECEIPT));
    writeFileSync(join(home, 'images', TEMPLATE, LEGACY_RECEIPT), DIGEST, { mode: 0o600 });
    writeFileSync(previousPath, DIGEST, { mode: 0o600 });
    expectStatus(MAC, 'unverified');
    nativeImage(home);
    expectStatus(LINUX_ARM, 'unverified');
    for (const identity of [
      { ...PINNED_BACKEND, implementation: 'other' },
      { ...PINNED_BACKEND, version: 'smolvm 1.38.0' },
      { ...PINNED_BACKEND, network: 'other' },
    ]) {
      expectStatus(MAC, 'unverified', identity);
      expect(
        hasAuthEvidence({ home, target: MAC, backend: { identity } }, TEMPLATE, CODEX, MODE),
      ).toBe(false);
    }

    const verify = () =>
      runCli(['auth', 'verify', 'codex'], NATIVE, commandPlatform(MAC, PINNED_BACKEND));
    const failVerification = () => {
      const backend = fixture('timeout').host.backend;
      const create = backend.create;
      vi.mocked(engines.openSmolvm).mockReturnValue({
        ...backend,
        create: (name, spec) => {
          expect(existsSync(path)).toBe(false);
          expect(existsSync(previousPath)).toBe(false);
          create(name, spec);
        },
      });
      expect(verify).toThrow('confirm rejection');
      expect(existsSync(path)).toBe(false);
      expect(existsSync(previousPath)).toBe(false);
      expectStatus(MAC, 'unverified');
    };
    failVerification();

    writeFileSync(previousPath, DIGEST);
    vi.mocked(engines.openSmolvm).mockReturnValue(fixture().host.backend);
    expect(verify()).toBe(0);
    expect(readFileSync(path, 'utf8')).toContain('abx-provider-v3');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    failVerification();
  });

  it('requires a fresh probe on a second machine with the same Linux architecture', () => {
    nativeImage(home, LINUX_ARM);
    const host = { home, target: LINUX_ARM, backend: { identity: PINNED_BACKEND } };
    const verify = () =>
      runCli(['auth', 'verify', 'codex'], NATIVE, commandPlatform(LINUX_ARM, PINNED_BACKEND));
    const scope = vi.spyOn(machineIdentity, 'machineScope').mockReturnValue('a'.repeat(64));
    expect(verify()).toBe(0);
    const first = authReceipt(host, TEMPLATE, CODEX, MODE);
    const firstContent = readFileSync(first.path, 'utf8');
    expectStatus(LINUX_ARM, 'verified');

    scope.mockReturnValue('b'.repeat(64));
    const second = authReceipt(host, TEMPLATE, CODEX, MODE);
    expect(second.path).not.toBe(first.path);
    expectStatus(LINUX_ARM, 'unverified');
    writeFileSync(second.path, firstContent, { mode: 0o600 });
    expectStatus(LINUX_ARM, 'unverified');
    expect(verify()).toBe(0);
    expectStatus(LINUX_ARM, 'verified');

    scope.mockReturnValue(undefined);
    expectStatus(LINUX_ARM, 'unverified');
    expect(verify).toThrow('local machine identity');
  });

  it('refuses the original Linux v2 slot and header even if copied to the v3 slot', () => {
    nativeImage(home, LINUX_ARM);
    const host = { home, target: LINUX_ARM, backend: { identity: PINNED_BACKEND } };
    const receipt = authReceipt(host, TEMPLATE, CODEX, MODE);
    const policy = receipt.prefix.trimEnd().split('\n').at(-1);
    const oldHeader = [
      'abx-provider-v2',
      'linux',
      'arm64',
      'smolvm',
      'smolvm 1.38.2',
      'virtio-net',
      TEMPLATE,
      policy,
      '',
    ].join('\n');
    const oldKey = createHash('sha256').update(oldHeader).digest('hex');
    expect(receipt.previousPath).toBe(
      join(home, 'images', TEMPLATE, 'auth-' + oldKey + '.verified'),
    );
    writeFileSync(receipt.previousPath, oldHeader + DIGEST, { mode: 0o600 });
    expectStatus(LINUX_ARM, 'unverified');
    writeFileSync(receipt.path, oldHeader + DIGEST, { mode: 0o600 });
    expectStatus(LINUX_ARM, 'unverified');
  });

  it('rejects malformed, oversized, misplaced or wrong-digest evidence at the matching path', () => {
    nativeImage(home);
    const host = { home, target: LINUX_ARM, backend: { identity: PINNED_BACKEND } };
    const receipt = authReceipt(host, TEMPLATE, CODEX, MODE);
    const valid = receipt.prefix + DIGEST;
    for (const content of [
      DIGEST,
      valid.replace('abx-provider-v3', 'abx-provider-v2'),
      valid.replace('linux', 'darwin'),
      valid.replace('arm64', 'x64'),
      valid.replace('virtio-net', 'other'),
      valid.replace(TEMPLATE, 'template-Other1'),
      valid.replace('smolvm 1.38.2', 'smolvm 1.38.0'),
      valid.replace('linux\n', ''),
      valid.replace('linux', 'extra\nlinux'),
      valid + '\n',
      valid + 'x'.repeat(1024),
      receipt.prefix + '0'.repeat(64),
      valid.slice(0, -1),
    ]) {
      writeFileSync(receipt.path, content, { mode: 0o600 });
      expect(hasAuthEvidence(host, TEMPLATE, CODEX, MODE)).toBe(false);
      expectStatus(LINUX_ARM, 'unverified');
    }
  });

  it('rechecks the selected image after the probe even when both packs have identical bytes', () => {
    const replacement = 'template-Other1';
    cpSync(join(home, 'images', TEMPLATE), join(home, 'images', replacement), { recursive: true });
    const f = fixture();
    expect(() =>
      verifyProvider(f.host, CODEX, {
        config: CONFIG,
        resolve: (bindings, force) => {
          nativeImage(home, MAC, replacement);
          return f.resolve(bindings, force);
        },
      }),
    ).toThrow('verified template changed');
    expect(hasAuthEvidence(f.host, TEMPLATE, CODEX, MODE)).toBe(false);
    expectStatus(MAC, 'unverified');
  });
});

const CLAUDE = getAgent('claude')!;
const CLAUDE_ENTRY = {
  agent: 'claude' as const,
  provider: 'anthropic',
  mode: 'api-key',
  from: 'pass://test/claude',
};
const CLAUDE_CONFIG = { agents: [CLAUDE_ENTRY], github: [] };
const CLAUDE_MODE = selectedMode(CLAUDE_ENTRY, CLAUDE);
if (!bindsCredential(CLAUDE_MODE)) {
  throw new Error('The Claude fixture must select a host credential mode.');
}

const CLAUDE_STREAM = [
  '{"type":"system","subtype":"init"}',
  '{"type":"stream_event","event":{"type":"message_start"}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"ABX_AUTH_OK"}',
].join('\n');
const CLAUDE_REJECTION =
  '{"type":"result","subtype":"success","is_error":true,"result":"Invalid API key"}';

describe('Claude API-key verification through the adapter probe', () => {
  it('rejects a placeholder key before resolving the real one and records a receipt', () => {
    const f = claudeFixture();
    verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve });
    expect(f.events).toEqual([
      'start',
      'version',
      'handle',
      'egress',
      'rejected',
      'stop',
      'resolve',
      'start',
      'accepted',
      'delete',
    ]);
    expect(hasAuthEvidence(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE)).toBe(true);

    writeFileSync(join(home, 'images', TEMPLATE, 'base.smolmachine'), 'different template bytes');
    expect(hasAuthEvidence(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE)).toBe(false);
  });

  it('runs the declared streaming turn with the guest settings of the mode', () => {
    const f = claudeFixture();
    verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve });
    const [turn] = f.turns;
    expect(turn?.args.slice(0, 4)).toEqual([
      'timeout',
      '--kill-after=5s',
      '90s',
      '/usr/local/bin/claude',
    ]);
    expect(turn?.args).toContain('--bare');
    expect(turn?.args).toContain('--no-session-persistence');
    expect(turn?.env).toMatchObject({
      HOME: BOX_HOME,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128',
    });
  });

  it('resolves no key when the guest variable is not the handle for this binding', () => {
    const f = claudeFixture({ handle: 'SMOL_PLACEHOLDER_OPENAI_' + 'A'.repeat(32) });
    expect(() =>
      verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve }),
    ).toThrow('placeholder or restricted network failed verification');
    expect(f.events).not.toContain('resolve');
    expect(f.machines.size).toBe(0);
  });

  it('resolves no key when the template holds another Claude version', () => {
    const f = claudeFixture({ version: '2.1.330 (Claude Code)' });
    expect(() =>
      verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve }),
    ).toThrow('The pinned agent');
    expect(f.events).not.toContain('resolve');
  });

  it('keeps sensitive turn output out of the error and leaves no receipt', () => {
    const f = claudeFixture({ accepted: 'dummy-sensitive-response' });
    let message = '';
    try {
      verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve });
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain('The live agent turn failed verification.');
    expect(message).not.toContain('dummy-sensitive-response');
    expect(hasAuthEvidence(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE)).toBe(false);
    expect(f.machines.size).toBe(0);
  });

  it('revokes an existing receipt before a repeat run, even one interrupted before boot', () => {
    const f = claudeFixture();
    verifyProvider(f.host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve });
    const receipt = authReceipt(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE).path;
    expect(existsSync(receipt)).toBe(true);

    const interrupted = claudeFixture();
    interrupted.backend.create = () => {
      throw new Error('Synthetic probe interrupted');
    };
    expect(() =>
      verifyProvider(interrupted.host, CLAUDE, {
        config: CLAUDE_CONFIG,
        resolve: interrupted.resolve,
      }),
    ).toThrow('Synthetic probe interrupted');
    expect(existsSync(receipt)).toBe(false);
    expect(hasAuthEvidence(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE)).toBe(false);
  });

  it('cannot change evidence while a credential-bound start holds the template lock', () => {
    const lock = exclusiveLock();
    const f = claudeFixture();
    const host = { ...f.host, lock };
    withTemplateAuthLock(lock, home, TEMPLATE, () => {
      expect(() =>
        verifyProvider(host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve }),
      ).toThrow('Could not lock');
    });
    expect(f.events).toEqual([]);

    verifyProvider(host, CLAUDE, { config: CLAUDE_CONFIG, resolve: f.resolve });
    expect(hasAuthEvidence(f.host, TEMPLATE, CLAUDE, CLAUDE_MODE)).toBe(true);
  });
});

const unused = (): never => {
  throw new Error('Unexpected call');
};

const exclusiveLock = (): Lock => {
  const paths = new Set<string>();
  return {
    acquire: (path: string) => {
      assertLockLocation(path);
      if (paths.has(path)) {
        return -1;
      }

      paths.add(path);
      return 1;
    },
    release: () => {
      paths.clear();
    },
  };
};

type ClaudeFixtureOptions = { handle?: string; version?: string; accepted?: string };

const claudeFixture = (options: ClaudeFixtureOptions = {}) => {
  const { env, host: endpoint, name: binding } = CLAUDE_MODE.credential;
  const events: Array<string> = [];
  const turns: Array<{ args: ReadonlyArray<string>; env: Record<string, string> | undefined }> = [];
  const machines = new Map<string, { status: FakeStatus; key: string }>();
  const makeVm = (name: string): FakeVm => {
    const machine = machines.get(name)!;
    return {
      start: (values) => {
        events.push('start');
        machine.status.state = 'running';
        machine.key = values?.[env] ?? '';
      },
      stop: () => {
        events.push('stop');
        machine.status.state = 'stopped';
      },
      exec: (args, exec) => {
        expect(exec?.cwd).toBe(BOX_HOME);
        if (args[0] === 'printenv') {
          events.push('handle');
          const handle = options.handle ?? 'SMOL_PLACEHOLDER_ANTHROPIC_' + 'F'.repeat(32);
          return { code: 0, stdout: handle + '\n', stderr: '' };
        }

        if (args.at(-1) === '--version') {
          events.push('version');
          return { code: 0, stdout: options.version ?? '2.1.334 (Claude Code)\n', stderr: '' };
        }

        if (args.includes('verify-egress')) {
          events.push('egress');
          return { code: 0, stdout: '', stderr: '' };
        }

        turns.push({ args, env: exec?.env });
        if (machine.key === 'live-key') {
          events.push('accepted');
          return { code: 0, stdout: options.accepted ?? CLAUDE_STREAM, stderr: '' };
        }

        events.push('rejected');
        return { code: 1, stdout: CLAUDE_REJECTION, stderr: '' };
      },
      refreshCredential: unused,
      removeCredential: unused,
      invocation: unused,
      copyTo: unused,
      copyFrom: unused,
    };
  };
  const backend: FakeSmolvm = {
    identity: PINNED_BACKEND,
    create: (name, spec) => {
      expect(spec.network).toMatchObject({
        mode: 'restricted',
        credentials: [{ name: binding, env, host: endpoint }],
      });
      const status: FakeStatus = {
        name,
        state: 'created',
        reportedState: 'created',
        labels: { [OWNERSHIP]: name },
        network: true,
        hosts: ['=' + endpoint],
        credentials: [{ name: binding, env, hosts: [endpoint], extraAuthority: false }],
        mounts: 0,
        sharedFolders: [],
        ports: 0,
        additionalEgress: false,
        hostAttachments: false,
      };
      machines.set(name, { status, key: '' });
    },
    machine: makeVm,
    status: (name) => machines.get(name)?.status,
    networkEvidence: (status) =>
      expectedNetEvidence(networkPolicy('restricted', [endpoint]), status),
    delete: (name) => {
      events.push('delete');
      machines.delete(name);
    },
    list: unused,
    pack: unused,
    setLabel: unused,
    disableNetwork: unused,
  };
  const host: VerificationHost = {
    home,
    backend,
    lock: LOCK,
    target: detectHostTarget('darwin', 'arm64'),
  };
  const resolve = () => {
    for (const { status } of machines.values()) {
      expect(status.state).toBe('stopped');
    }

    events.push('resolve');
    return { [env]: 'live-key' };
  };
  return { host, backend, resolve, events, turns, machines };
};

const fixture = (failure = '401') => {
  const machines = new Map<string, { status: FakeStatus; token: string }>();
  const resolves: Array<boolean> = [];
  const removed: Array<string> = [];
  const successes: Array<string> = [];
  const makeVm = (name: string): FakeVm => {
    const machine = machines.get(name)!;
    return {
      start: (env) => {
        machine.status.state = 'running';
        machine.token = env?.[ENV] ?? '';
      },
      stop: () => {
        machine.status.state = 'stopped';
      },
      refreshCredential: (binding, env) => {
        expect(binding).toBe(BINDING);
        machine.token = env[ENV] ?? '';
      },
      removeCredential: (binding) => {
        expect(binding).toBe(BINDING);
        removed.push(name);
        machine.token = '';
        machine.status.credentials = [];
      },
      exec: (args, options) => {
        expect(options?.cwd).toBe(BOX_HOME);
        if (args[0] === 'printenv') {
          return {
            code: 0,
            stdout: 'SMOL_PLACEHOLDER_CODEX_CHATGPT_' + 'A'.repeat(32),
            stderr: '',
          };
        }

        if (args.includes('--version')) {
          return { code: 0, stdout: 'codex-cli 0.173.0', stderr: '' };
        }

        if (args[0] !== 'timeout' || args === MODE.prepareGuest || args.includes('verify-egress')) {
          return { code: 0, stdout: '', stderr: '' };
        }

        if (machine.token === 'first' || machine.token === 'second') {
          successes.push(machine.token);
          return { code: 0, stdout: STREAM, stderr: '' };
        }

        return { code: 1, stdout: '', stderr: failure };
      },
      invocation: unused,
      copyTo: unused,
      copyFrom: unused,
    };
  };
  const backend: FakeSmolvm = {
    identity: PINNED_BACKEND,
    create: (name) => {
      const status: FakeStatus = {
        name,
        state: 'created',
        reportedState: 'created',
        labels: { [OWNERSHIP]: name },
        network: true,
        hosts: ['=' + ENDPOINT],
        credentials: [{ name: BINDING, env: ENV, hosts: [ENDPOINT], extraAuthority: false }],
        mounts: 0,
        sharedFolders: [],
        ports: 0,
        additionalEgress: false,
        hostAttachments: false,
      };
      machines.set(name, { status, token: '' });
    },
    machine: makeVm,
    status: (name) => machines.get(name)?.status,
    networkEvidence: (status) =>
      expectedNetEvidence(networkPolicy('restricted', [ENDPOINT]), status),
    delete: (name) => {
      machines.delete(name);
    },
    list: unused,
    pack: unused,
    setLabel: unused,
    disableNetwork: unused,
  };
  const host: VerificationHost = {
    home,
    backend,
    lock: LOCK,
    target: detectHostTarget('darwin', 'arm64'),
  };
  const resolve = (_: unknown, force: boolean) => {
    resolves.push(force);
    return { [ENV]: force ? 'second' : 'first' };
  };
  return { host, resolve, resolves, successes, machines, removed };
};
