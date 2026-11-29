import { describe, expect, it } from 'vite-plus/test';

import { parseSecretReference } from './references.ts';

const INVALID = 'Invalid secret reference. Use a supported provider URI.';

const REJECTED: Array<[string, string]> = [
  ['a raw secret', 'sk-ant-api03-not-a-reference'],
  ['no scheme', '://vault/item/field'],
  ['an unknown scheme', 'vault://team/service'],
  ['an empty location', 'pass://'],
  ['padding around the location', 'pass:// team/service'],
  ['an empty path segment', 'pass://team//service'],
  ['a dot segment', 'pass://team/./service'],
  ['a parent segment', 'pass://team/../service'],
  ['a trailing slash', 'pass://team/service/'],
  ['a leading dash that a manager would read as an option', 'pass://-flag/service'],
  ['a backslash', String.raw`pass://team\service`],
  ['a control character', 'pass://team/ser\u0007vice'],
  ['a newline', 'pass://team/service\nextra'],
  ['a keyring account that starts with punctuation', 'keyring://:account'],
  ['a keyring account with a space', 'keyring://my account'],
  ['an op reference with fewer than three segments', 'op://vault/item'],
  ['an op reference with an empty segment', 'op://vault//field'],
  ['a sops reference without a key', 'sops:///etc/secrets.yaml'],
  ['a sops reference with an empty key', 'sops:///etc/secrets.yaml#'],
  ['a sops reference with two keys', 'sops:///etc/secrets.yaml#a#b'],
  ['a sops reference with a relative file', 'sops://secrets.yaml#key'],
  ['a sops file that walks out of its directory', 'sops:///etc/../secrets.yaml#key'],
  ['a systemd credential with a path separator in a name', 'systemd-creds://a/b'],
  ['a relative systemd credential file', 'systemd-creds://./key'],
  ['a reference over the length limit', 'pass://' + 'a'.repeat(1024)],
];

describe('parseSecretReference', () => {
  it('reads each supported provider scheme', () => {
    expect(parseSecretReference('keyring://claude:anthropic:api-key')).toEqual({
      kind: 'keyring',
      account: 'claude:anthropic:api-key',
    });
    expect(parseSecretReference('op://vault/item/field')).toEqual({
      kind: 'op',
      uri: 'op://vault/item/field',
    });
    expect(parseSecretReference('pass://team/service')).toEqual({
      kind: 'pass',
      entry: 'team/service',
    });
    expect(parseSecretReference('gopass://team/service')).toEqual({
      kind: 'gopass',
      entry: 'team/service',
    });
    expect(parseSecretReference('sops:///etc/secrets.yaml#anthropic')).toEqual({
      kind: 'sops',
      file: '/etc/secrets.yaml',
      key: 'anthropic',
    });
    expect(parseSecretReference('systemd-creds://anthropic-key')).toEqual({
      kind: 'systemd-creds',
      nameOrFile: 'anthropic-key',
    });
    expect(parseSecretReference('systemd-creds:///run/credentials/key')).toEqual({
      kind: 'systemd-creds',
      nameOrFile: '/run/credentials/key',
    });
  });

  it.each(REJECTED)('rejects %s', (_name, reference) => {
    expect(() => parseSecretReference(reference)).toThrow(INVALID);
  });

  it('does not echo the rejected value in the error', () => {
    let thrown: unknown;
    try {
      parseSecretReference('sk-ant-api03-very-secret');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = thrown instanceof Error ? thrown.message : '';
    expect(message).not.toContain('very-secret');
  });

  it('accepts a reference exactly at the length limit', () => {
    const entry = 'a'.repeat(1024 - 'pass://'.length);
    expect(parseSecretReference('pass://' + entry)).toEqual({ kind: 'pass', entry });
  });
});
