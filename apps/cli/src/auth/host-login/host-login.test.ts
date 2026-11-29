import { HostGrantRejectedError } from '@agent-box/agent-api';
import * as platform from '@agent-box/host-platform';
import { detectHostTarget } from '@agent-box/host-platform';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@agent-box/host-platform', { spy: true });
import { join } from 'node:path';

import type { Lock } from '../../lock.ts';
import type { HostLoginCommand, HostLoginRuntime } from './command.ts';

import { assertLockLocation } from '../../lock.fixture.ts';
import {
  loginHostProfile,
  resolveHostProfile,
  selectHostProfile,
  withCurrentHostToken,
} from './profiles.ts';
import { assertPrivateDatabase } from './store.ts';

const CODEX_OWNER = 'codex';
const PROFILE = 'work';
const WORKSPACE = 'fixture-workspace';
const LOGIN_ID = 'native-login-fixture';
const REPLACEMENT_LOGIN = 'replacement-profile-fixture';
const EXPIRY_MS = 15 * 60_000;
const SECONDS_TO_MS = 1000;
const OPENAI_CLAIMS = 'https://api.openai.com/auth';

let home: string;
let held: string | undefined;

const lock: Lock = {
  acquire: (path) => {
    assertLockLocation(path);
    expect(held).toBeUndefined();
    held = path;
    return 1;
  },
  release: () => {
    expect(held).toBeDefined();
    held = undefined;
  },
};

const runtime = (overrides: Partial<HostLoginRuntime>): HostLoginRuntime => ({
  login: () => {
    throw new Error('Unexpected login.');
  },
  captureProgram: () => {
    throw new Error('Unexpected native program.');
  },
  capture: () => {
    throw new Error('Unexpected native command.');
  },
  readDatabase: () => {
    throw new Error('Unexpected database read.');
  },
  ...overrides,
});

const writeStore = (directory: string | undefined, record: unknown): void => {
  if (directory === undefined) {
    throw new Error('Missing isolated profile directory.');
  }

  writeFileSync(join(directory, 'auth.json'), JSON.stringify(record), { mode: 0o600 });
};

const fixtureJwt = (account: string, expiry: number, generation: string): string => {
  const claims = {
    [OPENAI_CLAIMS]: { chatgpt_account_id: account },
    exp: Math.floor(expiry / SECONDS_TO_MS),
    generation,
  };
  return ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'fixture'].join('.');
};

const codexStore = (options: { account?: string; loginId?: string; generation: string }) => {
  const account = options.account ?? WORKSPACE;
  const access = fixtureJwt(account, Date.now() + EXPIRY_MS, options.generation);
  return {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: access,
      access_token: access,
      refresh_token: 'fixture-only-refresh',
      account_id: account,
      login_owner_id: options.loginId ?? LOGIN_ID,
    },
  };
};

const piStore = (id: string, access: string, expires: number) => ({
  openai: {
    type: 'oauth',
    access,
    refresh: 'synthetic-pi-refresh',
    expires,
    clientId: id,
    scopes: ['chatgpt.tokens.use.direct'],
  },
});

// Starts a login only far enough to inspect the pinned command the host built for the client.
const profileCommand = (
  client: 'codex' | 'opencode' | 'pi',
  system: string,
): HostLoginCommand | undefined => {
  let invocation: HostLoginCommand | undefined;
  const inspect = runtime({
    login: (command) => {
      invocation = command;
      throw new Error('Stop after inspecting the pinned command.');
    },
  });
  expect(() =>
    loginHostProfile(
      { home, lock, client, profile: PROFILE, target: detectHostTarget(system, 'arm64') },
      inspect,
    ),
  ).toThrow('Stop after inspecting');
  return invocation;
};

describe('native host login profiles', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'abx-host-login-'));
    held = undefined;
  });

  afterEach(() => {
    try {
      if (held !== undefined) {
        throw new Error(`Expected host login lock to be released, but still held: ${held}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('publishes an isolated profile and resolves a rotated Codex grant under its lock', () => {
    const initial = codexStore({ generation: 'initial' });
    const rotated = codexStore({ generation: 'rotated' });
    const process = runtime({
      login: (command, args) => {
        expect(held).toBe(join(home, 'locks', 'profiles', 'host', CODEX_OWNER, PROFILE + '.lock'));
        expect(command.environment.CODEX_HOME).toBe(command.environment.HOME);
        expect(command.environment.HOME).not.toBe(
          join(home, 'profiles', 'host', CODEX_OWNER, PROFILE),
        );
        expect(args).toEqual(['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth']);
        writeStore(command.environment.HOME, initial);
      },
      captureProgram: (command, program, args) => {
        expect(held).toBeDefined();
        expect(program).toContain('getAuthStatus');
        expect(args).toEqual(['true']);
        writeStore(command.environment.HOME, rotated);
        return JSON.stringify({ authMethod: 'chatgpt', authToken: rotated.tokens.access_token });
      },
    });
    const selected = { home, lock, client: CODEX_OWNER, profile: PROFILE } as const;
    expect(loginHostProfile(selected, process)).toEqual({ account: WORKSPACE });

    const actual = resolveHostProfile({ ...selected, account: WORKSPACE, refresh: true }, process);
    expect(actual.token).toBe(rotated.tokens.access_token);
    expect(actual.expiresAt).toBeGreaterThan(Date.now());
    expect(() => loginHostProfile(selected, process)).toThrow('already exists');
  });

  it('rejects a different Codex workspace or login identity before resolving a bearer', () => {
    const selected = { home, lock, client: CODEX_OWNER, profile: PROFILE } as const;
    loginHostProfile(
      selected,
      runtime({
        login: (command) =>
          writeStore(command.environment.HOME, codexStore({ generation: 'initial' })),
      }),
    );
    const directory = join(home, 'profiles', 'host', CODEX_OWNER, PROFILE);
    writeStore(directory, codexStore({ loginId: REPLACEMENT_LOGIN, generation: 'new' }));

    expect(() => resolveHostProfile({ ...selected, account: WORKSPACE }, runtime({}))).toThrow(
      HostGrantRejectedError,
    );
    expect(() =>
      resolveHostProfile({ ...selected, account: 'other-workspace' }, runtime({})),
    ).toThrow(HostGrantRejectedError);
  });

  it('detects a workspace change made by the native Codex refresh', () => {
    const selected = { home, lock, client: CODEX_OWNER, profile: PROFILE } as const;
    const rotated = codexStore({ account: 'other-workspace', generation: 'new' });
    const process = runtime({
      login: (command) =>
        writeStore(command.environment.HOME, codexStore({ generation: 'initial' })),
      captureProgram: (command) => {
        writeStore(command.environment.HOME, rotated);
        return JSON.stringify({ authMethod: 'chatgpt', authToken: rotated.tokens.access_token });
      },
    });
    loginHostProfile(selected, process);

    expect(() =>
      resolveHostProfile({ ...selected, account: WORKSPACE, refresh: true }, process),
    ).toThrow(HostGrantRejectedError);
  });

  it('distinguishes Codex revocation from a retryable unsuccessful rotation', () => {
    const initial = codexStore({ generation: 'initial' });
    const selected = { home, lock, client: CODEX_OWNER, profile: PROFILE } as const;
    loginHostProfile(
      selected,
      runtime({ login: (command) => writeStore(command.environment.HOME, initial) }),
    );
    const options = { ...selected, account: WORKSPACE, refresh: true };
    const revoked = runtime({
      captureProgram: () => JSON.stringify({ authMethod: 'chatgpt', authToken: null }),
    });
    const unchanged = runtime({
      captureProgram: () =>
        JSON.stringify({ authMethod: 'chatgpt', authToken: initial.tokens.access_token }),
    });
    expect(() => resolveHostProfile(options, revoked)).toThrow(HostGrantRejectedError);
    expect(() => resolveHostProfile(options, unchanged)).toThrow('has not rotated');
  });

  it('asks Pi to refresh through its own CLI and pins the specific consent identity', () => {
    const expiry = Date.now() + EXPIRY_MS;
    const issued = 'issued-pi-client';
    const rotated = 'synthetic-pi-rotated';
    const selected = { home, lock, client: 'pi', profile: PROFILE } as const;
    const process = runtime({
      login: (command, args) => {
        expect(args).toEqual(['auth', 'login', 'openai']);
        expect(command.environment.PI_CODING_AGENT_DIR).toBe(command.environment.HOME);
        writeStore(command.environment.HOME, piStore(issued, 'synthetic-pi-initial', expiry));
      },
      capture: (command, args) => {
        expect(args.slice(0, -1)).toEqual([
          'auth',
          'print-bearer-token',
          '--provider',
          'openai',
          '--min-expiry',
        ]);
        const requestedMinimum = Number.parseInt(args.at(-1) ?? '', 10);
        expect(requestedMinimum).toBeGreaterThan(expiry - Date.now());
        writeStore(command.environment.HOME, piStore(issued, rotated, Date.now() + EXPIRY_MS));
        return rotated + '\n';
      },
    });
    const { account } = loginHostProfile(selected, process);
    expect(account).toMatch(/^pi-[a-f0-9]{64}$/u);
    expect(resolveHostProfile({ ...selected, account, refresh: true }, process).token).toBe(
      rotated,
    );

    const directory = join(home, 'profiles', 'host', 'pi', PROFILE);
    writeStore(directory, piStore('different-Pi-consent', 'synthetic-pi-other', expiry));
    expect(() => resolveHostProfile({ ...selected, account }, runtime({}))).toThrow(
      HostGrantRejectedError,
    );
  });

  it.each([
    { system: 'darwin', home: '/Users/fixture', client: 'pi', roots: ['/Users/fixture/.pi'] },
    { system: 'darwin', home: '/Users/fixture', client: 'codex', roots: [] },
    { system: 'darwin', home: '/Users/fixture', client: 'opencode', roots: [] },
    { system: 'linux', home: '/home/fixture', client: 'pi', roots: ['/home/fixture/.pi'] },
    { system: 'linux', home: '/home/fixture', client: 'codex', roots: [] },
    { system: 'linux', home: '/home/fixture', client: 'opencode', roots: [] },
  ] as const)(
    'passes only the $system install roots declared by $client',
    ({ system, home: accountHome, client, roots }) => {
      const account = vi.spyOn(platform, 'currentAccount').mockReturnValue({
        homedir: accountHome,
        username: 'fixture',
        uid: 1500,
        gid: 1500,
      });
      try {
        expect(profileCommand(client, system)?.trustedRoots).toEqual(roots);
      } finally {
        account.mockRestore();
      }
    },
  );

  it.each([
    {
      client: 'codex',
      helper: 'node',
      linuxPackage: { name: '@openai/codex', entry: 'bin/codex.js' },
    },
    {
      client: 'pi',
      helper: undefined,
      linuxPackage: { name: '@earendil-works/pi-coding-agent', entry: 'dist/bundle/cli.js' },
    },
    { client: 'opencode', helper: 'sqlite3', linuxPackage: undefined },
  ] as const)(
    'uses the Linux package and helper declared by $client',
    ({ client, helper, linuxPackage }) => {
      const command = profileCommand(client, 'linux');
      expect(command?.target.os).toBe('linux');
      expect(command?.helper).toBe(helper);
      expect(command?.linuxPackage).toEqual(linuxPackage);
    },
  );

  it('selects an existing named profile using identity metadata alone', () => {
    const selected = {
      home,
      lock,
      client: CODEX_OWNER,
      profile: PROFILE,
      target: detectHostTarget('darwin', 'arm64'),
    } as const;
    loginHostProfile(
      selected,
      runtime({
        login: (command) =>
          writeStore(command.environment.HOME, codexStore({ generation: 'initial' })),
      }),
    );

    const directory = join(home, 'profiles', 'host', CODEX_OWNER, PROFILE);
    rmSync(join(directory, 'auth.json'));
    expect(selectHostProfile(selected)).toEqual({ account: WORKSPACE });
    writeFileSync(join(directory, 'abx-identity.json'), JSON.stringify({ account: WORKSPACE }));
    expect(() => selectHostProfile(selected)).toThrow(HostGrantRejectedError);
    expect(() => selectHostProfile({ ...selected, profile: '../outside' })).toThrow('lowercase');
  });

  it('reads a private SQLite store and refuses linked sidecars or a changed profile boundary', () => {
    const db = join(home, 'grant.db');
    writeFileSync(db, '', { mode: 0o600 });
    assertPrivateDatabase(home, db);
    symlinkSync(db, db + '-wal');
    expect(() => assertPrivateDatabase(home, db)).toThrow('private host login profile');
    rmSync(db + '-wal');
    assertPrivateDatabase(home, db);
    expect(() =>
      assertPrivateDatabase(home, home + '/../' + home.split('/').at(-1) + '/grant.db'),
    ).toThrow('private host login profile');
    chmodSync(home, 0o755);
    expect(() => assertPrivateDatabase(home, db)).toThrow('private host login profile');
  });

  it('delivers only a current token under the profile lock without refreshing', () => {
    const selected = { home, lock, client: 'pi', profile: PROFILE } as const;
    const client = 'delivery-fixture-client';
    const initial = 'synthetic-pi-initial';
    const updated = 'synthetic-pi-updated';
    const expiry = Date.now() + EXPIRY_MS;
    const { account } = loginHostProfile(
      selected,
      runtime({
        login: (command) => {
          writeStore(command.environment.HOME, piStore(client, initial, expiry));
        },
      }),
    );
    const options = { ...selected, account };
    const directory = join(home, 'profiles', 'host', 'pi', PROFILE);
    let deliveries = 0;
    const deliver = (): void => {
      expect(held).toBe(join(home, 'locks', 'profiles', 'host', 'pi', PROFILE + '.lock'));
      deliveries += 1;
    };
    expect(withCurrentHostToken(options, initial, deliver, runtime({}))).toBe(true);
    writeStore(directory, piStore(client, updated, expiry));
    expect(withCurrentHostToken(options, initial, deliver, runtime({}))).toBe(false);
    writeStore(directory, piStore(client, updated, Date.now() - EXPIRY_MS));
    expect(withCurrentHostToken(options, updated, deliver, runtime({}))).toBe(false);
    writeStore(directory, piStore('replacement-client', updated, expiry));
    expect(() => withCurrentHostToken(options, updated, deliver, runtime({}))).toThrow(
      HostGrantRejectedError,
    );
    expect(deliveries).toBe(1);
  });

  it('isolates shared profile names by connected app and refuses symlink profiles', () => {
    const directory = join(home, 'profiles', 'host', CODEX_OWNER);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    symlinkSync(home, join(directory, PROFILE), 'dir');

    const selection = {
      home,
      lock,
      client: CODEX_OWNER,
      profile: PROFILE,
      account: WORKSPACE,
    } as const;
    expect(() => loginHostProfile(selection, runtime({}))).toThrow('already exists');
    expect(() => resolveHostProfile(selection, runtime({}))).toThrow('private host login');

    loginHostProfile(
      { ...selection, client: 'pi' },
      runtime({
        login: (command) =>
          writeStore(
            command.environment.HOME,
            piStore('isolated-pi-client', 'synthetic-pi-token', Date.now() + EXPIRY_MS),
          ),
      }),
    );
  });
});
