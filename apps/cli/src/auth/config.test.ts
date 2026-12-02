import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { readAuthConfig, withAuthConfigLock, writeAuthConfig } from './config.ts';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-auth-test-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('readAuthConfig', () => {
  it('round-trips user-only provider references and explicit GitHub repository mappings', () => {
    const path = join(directory, 'config.toml');
    const config = {
      agents: [
        {
          agent: 'claude' as const,
          provider: 'anthropic',
          mode: 'oauth-token',
          from: 'sops:///tmp/abx-secret-test.yaml#oauth-token',
        },
      ],
      github: [
        { repo: 'test/example', checkout: '/test/example', from: 'op://test/github/read-only' },
      ],
      connectors: ['claude' as const],
    };
    writeAuthConfig(config, path);
    expect(readAuthConfig(path)).toEqual(config);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('rejects raw secrets and untrusted configuration without exposing them', () => {
    const path = join(directory, 'config.toml');
    writeFileSync(
      path,
      [
        '[auth.claude]',
        'provider = "anthropic"',
        'mode = "api-key"',
        'from = "dummy-sensitive-value"',
      ].join('\n'),
    );
    expect(() => readAuthConfig(path)).toThrow('Invalid secret reference');

    for (const settings of [
      ['[agent.codex]', 'connectors = "on"'],
      ['[agent.claude]', 'connectors = "yes"'],
      ['[agent.claude]', 'connectors = "on"', 'extra = "on"'],
    ]) {
      writeFileSync(path, settings.join('\n'));
      expect(() => readAuthConfig(path)).toThrow('Invalid user auth configuration.');
    }

    writeFileSync(path, ['[agent.claude]', 'connectors = "off"'].join('\n'));
    expect(readAuthConfig(path).connectors).toEqual([]);

    const symlink = join(directory, 'linked.toml');
    symlinkSync(path, symlink);
    expect(() => readAuthConfig(symlink)).toThrow('Cannot safely read');
  });
});

describe('auth config in the abx home', () => {
  it('reads without creating the home and writes config.toml under the config lock', () => {
    const original = process.env.ABX_HOME;
    const home = join(directory, 'abx');
    process.env.ABX_HOME = home;
    try {
      expect(readAuthConfig()).toEqual({ agents: [], github: [], connectors: [] });
      expect(existsSync(home)).toBe(false);

      const acquired: Array<string> = [];
      const lock = {
        acquire: (path: string) => {
          acquired.push(path);
          return 1;
        },
        release: () => undefined,
      };
      const github = [{ repo: 'test/example', checkout: '/test/example', from: 'op://test/gh/ro' }];
      withAuthConfigLock(lock, (opened) => {
        expect(opened).toBe(home);
        writeAuthConfig({ agents: [], github, connectors: [] });
      });
      expect(acquired).toEqual([join(home, 'locks', 'config.lock')]);
      expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600);
      expect(readAuthConfig().github).toEqual(github);
    } finally {
      if (original === undefined) {
        delete process.env.ABX_HOME;
      } else {
        process.env.ABX_HOME = original;
      }
    }
  });
});
