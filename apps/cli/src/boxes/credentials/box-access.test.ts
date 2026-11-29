import type { AgentSelection } from '@agent-box/auth';

import { codex } from '@agent-box/agent-codex';
import { selectCredentialBindings, selectedMode } from '@agent-box/auth';
import { detectHostTarget } from '@agent-box/host-platform';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { LOCK } from '../../lock.fixture.ts';
import { selectBoxAccess } from './box-access.ts';

const host = { target: detectHostTarget('darwin', 'arm64'), home: '/unused', lock: LOCK };
const masked: AgentSelection = {
  agent: 'codex',
  provider: 'openai',
  mode: 'device',
  from: 'host-login://codex/work/organization',
};

const unverified = (): boolean => false;

describe('Codex credential access', () => {
  it('retains a masked device selection and switches to a fresh guest grant only by request', () => {
    const configured = [masked];
    expect(selectBoxAccess(configured, { primary: codex }, host).auth).toEqual(configured);
    const { auth } = selectBoxAccess(configured, { primary: codex, access: 'local' }, host);
    expect(auth[0]?.from).toBe('native://guest');
    expect(selectedMode(masked, codex)).toMatchObject({
      kind: 'host-login',
      client: { agent: 'codex' },
    });
    expect(selectedMode(auth[0]!, codex).kind).toBe('native-login');
    expect(selectCredentialBindings([codex], 'restricted', auth, unverified)).toEqual([]);
    expect(() => selectCredentialBindings([codex], 'restricted', configured, unverified)).toThrow(
      'unavailable',
    );
    expect(() => selectBoxAccess(auth, { primary: codex, access: 'masked' }, host)).toThrow(
      'Configure a masked',
    );
  });

  it('requires explicit profile selection for global defaults and excludes profiles from local access', () => {
    const global = [{ ...masked, from: 'native://global' }];
    expect(() => selectBoxAccess(global, { primary: codex }, host)).toThrow('--auth-profile');
    expect(() =>
      selectBoxAccess(global, { primary: codex, access: 'local', loginProfile: 'work' }, host),
    ).toThrow('local login');
    expect(selectBoxAccess(global, { primary: codex, loginProfile: 'personal' }, host)).toEqual({
      auth: global,
      profile: 'personal',
    });
  });

  it('selects a different masked workspace using only existing private profile metadata', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-masked-selection-'));
    try {
      const directory = join(home, 'profiles', 'host', 'codex', 'other_team');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(directory, 'abx-identity.json'),
        JSON.stringify({ account: 'other-org', identity: 'synthetic-id' }),
        { mode: 0o600 },
      );
      const selected = selectBoxAccess(
        [masked],
        { primary: codex, access: 'masked', loginProfile: 'other_team' },
        { ...host, home },
      );
      expect(selected.auth[0]?.from).toBe('host-login://codex/other_team/other-org');
      expect(selected.profile).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
