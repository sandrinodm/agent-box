import type { NativeLoginAuthMode } from '@agent-box/agent-api';

import { decodeJson } from '@agent-box/agent-api';
import { runGuestScript } from '@agent-box/agent-api/testing';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { cursor } from './index.ts';

const PERMISSION_BITS = 0o777;
const login = cursor.authModes.find(
  (mode): mode is NativeLoginAuthMode => mode.kind === 'native-login',
);

const withHome = (action: (home: string) => void): void => {
  const home = mkdtempSync(join(tmpdir(), 'abx-cursor-'));
  try {
    action(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const prepare = (home: string): { status: number | null; stderr: string } =>
  runGuestScript(login?.prepareGuest ?? [], { HOME: home });

describe('cursor adapter', () => {
  it('launches the dedicated binary with auto-update disabled and passes arguments through', () => {
    expect(cursor.executable).toBe('/usr/local/bin/cursor');
    expect(cursor.launch([])).toEqual(['/usr/local/bin/cursor', '--disable-auto-update']);
    expect(cursor.launch(['--print', 'fix it'])).toEqual([
      '/usr/local/bin/cursor',
      '--disable-auto-update',
      '--print',
      'fix it',
    ]);
  });

  it('needs no network host before a login is selected', () => {
    expect(cursor.hosts).toEqual([]);
  });

  it('pins a reviewed bundle by digest over HTTPS', () => {
    const { arm64: install, version } = cursor.install;
    expect(install.kind).toBe('directory-tarball');
    if (install.kind !== 'directory-tarball') {
      return;
    }

    expect(install.url.startsWith(`https://${install.host}/`)).toBe(true);
    expect(install.url).toContain(version);
    expect(install.hash).toBe('sha256');
    expect(install.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(install.requiredFiles).toEqual(['node', 'index.js', 'package.json']);
  });

  it('offers only a guest-native login, and marks API keys unsupported', () => {
    expect(cursor.authModes.map((mode) => [mode.kind, mode.provider, mode.mode])).toEqual([
      ['unsupported', 'cursor', 'api-key'],
      ['native-login', 'cursor', 'login'],
    ]);
  });

  it('allows the login hosts and keeps the credential store in the guest home', () => {
    expect(login?.hosts).toEqual(['api2.cursor.sh', 'cursor.com']);
    expect(login?.environment).toMatchObject({
      AGENT_CLI_CREDENTIAL_STORE: 'file',
      NO_OPEN_BROWSER: '1',
    });
    for (const key of ['CURSOR_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
      expect(login?.environment?.[key]?.startsWith('/home/agent/')).toBe(true);
    }
  });
});

describe('cursor native login guest setup', () => {
  it('creates the config with defaults, the HTTP/1 setting and a private login directory', () => {
    withHome((home) => {
      expect(prepare(home).status).toBe(0);
      const config = decodeJson(readFileSync(join(home, '.cursor', 'cli-config.json'), 'utf8'));
      expect(config).toEqual({
        version: 1,
        editor: { vimMode: false },
        permissions: { allow: [], deny: [] },
        network: { useHttp1ForAgent: true },
      });
      const privateDirectory = join(home, '.agent-box-cursor', 'cursor');
      expect(statSync(privateDirectory).mode & PERMISSION_BITS).toBe(0o700);
    });
  });

  it('keeps the user settings it does not own and is safe to run again', () => {
    withHome((home) => {
      mkdirSync(join(home, '.cursor'));
      const path = join(home, '.cursor', 'cli-config.json');
      writeFileSync(path, JSON.stringify({ editor: { vimMode: true }, theme: 'dark' }));
      expect(prepare(home).status).toBe(0);
      const first = readFileSync(path, 'utf8');
      expect(decodeJson(first)).toMatchObject({
        editor: { vimMode: true },
        theme: 'dark',
        network: { useHttp1ForAgent: true },
      });
      expect(prepare(home).status).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(first);
    });
  });

  it('refuses a login directory that other users can reach', () => {
    withHome((home) => {
      const directory = join(home, '.agent-box-cursor');
      mkdirSync(directory);
      chmodSync(directory, 0o755);
      expect(prepare(home).status).toBe(1);
    });
  });

  it('refuses a config that is not a JSON object', () => {
    withHome((home) => {
      mkdirSync(join(home, '.cursor'));
      const path = join(home, '.cursor', 'cli-config.json');
      writeFileSync(path, '[]');
      expect(prepare(home).status).toBe(1);
      expect(readFileSync(path, 'utf8')).toBe('[]');
    });
  });
});
