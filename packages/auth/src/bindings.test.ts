import { describe, expect, it } from 'vite-plus/test';

import type { CredentialBinding } from './bindings.ts';
import type { LoginReference } from './selection.ts';

import { resolveCredentialEnvironment } from './bindings.ts';

describe('host login bindings', () => {
  it('resolves the selected host profile through the supplied resolver', () => {
    const binding = {
      agent: 'codex',
      name: 'codex',
      env: 'TEST_TOKEN',
      host: 'example.org',
      reference: { kind: 'host-login', client: 'codex', profile: 'work', account: 'example' },
    } satisfies CredentialBinding;
    const calls: Array<LoginReference> = [];
    const resolveHostToken = (reference: LoginReference): string => {
      calls.push(reference);
      return 'test-token';
    };
    expect(() => resolveCredentialEnvironment([binding])).toThrow(
      'Host login requires a verified box context',
    );
    expect(resolveCredentialEnvironment([binding], { resolveHostToken })).toEqual({
      TEST_TOKEN: 'test-token',
    });
    expect(calls).toEqual([binding.reference]);
  });
});
