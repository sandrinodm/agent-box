import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';

import type { ProviderRuntime } from './provider-command.ts';

import { resolveSecrets, storeKeyringSecret } from './providers.ts';
import { parseSecretReference } from './references.ts';

type Request = Parameters<ProviderRuntime['capture']>[0];

describe('resolveSecrets', () => {
  it.each(['darwin', 'linux'])(
    'batches 1Password and sops and restores the original binding order on %s',
    (platform) => {
      const calls: Array<Request> = [];
      const runtime = fakeRuntime((request) => {
        calls.push(request);
        switch (request.command) {
          case 'op':
            return ['dummy-first', 'dummy-second', ''].join('\0');
          case 'sops':
            return '{"test-first":"dummy-a","test-second":"dummy-b"}';
          case 'pass':
            return 'dummy-pass\nlogin: unrelated\n';
          default:
            throw new Error('Unexpected provider');
        }
      }, platform);

      const references = [
        'op://test-vault/test-item/first',
        'sops:///tmp/abx-test.enc.json#test-first',
        'pass://test/example',
        'op://test-vault/test-item/second',
        'sops:///tmp/abx-test.enc.json#test-second',
      ].map(parseSecretReference);
      expect(resolveSecrets(references, runtime)).toEqual([
        'dummy-first',
        'dummy-a',
        'dummy-pass',
        'dummy-second',
        'dummy-b',
      ]);
      expect(calls.map((call) => call.command)).toEqual(['op', 'pass', 'sops']);
      expect(calls[0]?.args.slice(0, 4)).toEqual(['run', '--no-masking', '--', '/usr/bin/awk']);
      expect(calls[0]?.environment).toEqual({
        ABX_SECRET_0: 'op://test-vault/test-item/first',
        ABX_SECRET_1: 'op://test-vault/test-item/second',
      });
      expect(calls[1]?.args).toEqual(['show', '--', 'test/example']);
      expect(calls[2]?.args).toEqual([
        'decrypt',
        '--output-type=json',
        '--',
        '/tmp/abx-test.enc.json',
      ]);
    },
  );

  it.each([
    {
      platform: 'darwin',
      keyring: {
        command: 'security',
        args: ['find-generic-password', '-s', 'agent-box', '-a', 'test-account', '-w', '--'],
      },
    },
    {
      platform: 'linux',
      keyring: {
        command: 'secret-tool',
        args: ['lookup', '--', 'service', 'agent-box', 'account', 'test-account'],
      },
    },
  ])(
    'uses keyring and gopass only for the specified accounts and entries on $platform',
    ({ platform, keyring }) => {
      const calls: Array<Request> = [];
      const runtime = fakeRuntime((request) => {
        calls.push(request);
        return 'dummy-token\n';
      }, platform);

      const references = ['keyring://test-account', 'gopass://test/account'].map(
        parseSecretReference,
      );
      expect(resolveSecrets(references, runtime)).toEqual(['dummy-token', 'dummy-token']);
      expect(calls).toEqual([
        keyring,
        { command: 'gopass', args: ['show', '-o', '--', 'test/account'] },
      ]);
    },
  );

  it('resolves systemd credential names and encrypted files on Linux only', () => {
    const calls: Array<Request> = [];
    const runtime = fakeRuntime((request) => {
      calls.push(request);
      return 'dummy-systemd';
    }, 'linux');

    const references = ['systemd-creds://test', 'systemd-creds:///tmp/abx-test.cred'].map(
      parseSecretReference,
    );
    expect(resolveSecrets(references, runtime)).toEqual(['dummy-systemd', 'dummy-systemd']);
    expect(calls.map((call) => call.args)).toEqual([
      ['--user', '--version'],
      ['--user', '--newline=no', 'cat', '--', 'test'],
      ['--user', 'decrypt', '--', '/tmp/abx-test.cred', '-'],
    ]);

    const mac = fakeRuntime(() => {
      throw new Error('Must not call systemd on macOS');
    }, 'darwin');
    expect(() => resolveSecrets(references, mac)).toThrow('available only on Linux');
  });

  it.each(['darwin', 'linux'])(
    'redacts provider failures and refuses to return partial values on %s',
    (platform) => {
      const runtime = fakeRuntime((request) => {
        if (request.command === 'pass') {
          return 'dummy-resolved';
        }

        throw new Error('dummy-sensitive-output-and-credentials');
      }, platform);

      const references = ['pass://test/item', 'sops:///tmp/abx-private-file#test'].map(
        parseSecretReference,
      );
      expect(() => resolveSecrets(references, runtime)).toThrow(
        'The sops provider could not resolve the selected secret references.',
      );
    },
  );

  it.each(['darwin', 'linux'])(
    'rejects empty, multiline, and oversized secret responses on %s',
    (platform) => {
      const references = [parseSecretReference('gopass://test/item')];
      const invalid = ['', 'dummy-a\ndummy-b\n', 'x'.repeat(9 * 1024)];
      for (const output of invalid) {
        expect(() =>
          resolveSecrets(
            references,
            fakeRuntime(() => output, platform),
          ),
        ).toThrow('The gopass provider could not resolve');
      }
    },
  );
});

describe('keyring commands by platform', () => {
  it.each([
    {
      platform: 'darwin',
      command: 'security',
      lookup: ['find-generic-password', '-s', 'agent-box', '-a', 'test-account', '-w', '--'],
      store: ['add-generic-password', '-s', 'agent-box', '-a', 'test-account', '-U', '-w'],
    },
    {
      platform: 'linux',
      command: 'secret-tool',
      lookup: ['lookup', '--', 'service', 'agent-box', 'account', 'test-account'],
      store: [
        'store',
        '--label=agent-box',
        '--',
        'service',
        'agent-box',
        'account',
        'test-account',
      ],
    },
  ])('looks up and prompts for the selected account on $platform', (fixture) => {
    const captures: Array<Request> = [];
    const prompts: Array<Request> = [];
    const runtime: ProviderRuntime = {
      platform: fixture.platform,
      capture: (request) => {
        captures.push(request);
        return 'dummy-token\n';
      },
      prompt: (request) => {
        prompts.push(request);
      },
    };
    expect(resolveSecrets([parseSecretReference('keyring://test-account')], runtime)).toEqual([
      'dummy-token',
    ]);
    storeKeyringSecret('test-account', runtime);
    expect(captures).toEqual([{ command: fixture.command, args: [...fixture.lookup] }]);
    expect(prompts).toEqual([{ command: fixture.command, args: [...fixture.store] }]);
  });
});

function fakeRuntime(capture: ProviderRuntime['capture'], platform: string): ProviderRuntime {
  return {
    platform,
    capture,
    prompt: () => {
      throw new Error('Unexpected credential store prompt');
    },
  };
}

describe('Linux provider contracts', () => {
  it('passes only selected names to awk and decodes their NUL-delimited values', () => {
    const runtime = fakeRuntime((request) => {
      const [, , , executable, ...args] = request.args;
      expect(executable).toBe('/usr/bin/awk');
      expect(request.command).toBe('op');
      expect(args).not.toContain('synthetic-one');
      return execFileSync('/usr/bin/awk', args, {
        encoding: 'utf8',
        env: { ABX_SECRET_0: 'synthetic-one', ABX_SECRET_1: 'synthetic two' },
      });
    }, 'linux');
    expect(
      resolveSecrets(['op://vault/item/a', 'op://vault/item/b'].map(parseSecretReference), runtime),
    ).toEqual(['synthetic-one', 'synthetic two']);
  });

  it('stops before named or encrypted-file access when user credentials are unsupported', () => {
    for (const ref of ['systemd-creds://test', 'systemd-creds:///tmp/test.cred']) {
      const calls: Array<Request> = [];
      const runtime = fakeRuntime((request) => {
        calls.push(request);
        throw new Error('synthetic sensitive output');
      }, 'linux');
      expect(() => resolveSecrets([parseSecretReference(ref)], runtime)).toThrow(
        'The systemd-creds provider requires a version supporting --user.',
      );
      expect(calls).toEqual([{ command: 'systemd-creds', args: ['--user', '--version'] }]);
    }
  });
});
