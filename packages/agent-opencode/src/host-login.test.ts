import { HostGrantRejectedError } from '@agent-box/agent-api';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vite-plus/test';

import { readOpenCodeHostGrant, resolveOpenCodeHostToken } from './host-login.ts';

const PROFILE = '/tmp/opencode-profile-fixture';
const GRANT_ID = 'cred_fixture';
const CLIENT_ID = 'client_fixture';
const EXPIRY_MS = 2_000_000_000_000;
const SHARING = {
  type: 'oauth',
  methodID: 'chatgpt-token-sharing',
  access: 'fixture-bearer',
  expires: EXPIRY_MS,
  metadata: { clientID: CLIENT_ID, scopes: ['chatgpt.tokens.use.direct'] },
};

describe('OpenCode host login', () => {
  it('reads only the pinned OpenCode grant columns for status', () => {
    const grant = readOpenCodeHostGrant(PROFILE, (path, query) => {
      expect(path).toBe(PROFILE + '/data/opencode/opencode.db');
      expect(query).toContain("WHERE integration_id = 'openai'");
      expect(query).not.toContain('refresh');
      return JSON.stringify([
        { id: GRANT_ID, active: 1, ...SHARING, metadata: JSON.stringify(SHARING.metadata) },
      ]);
    });
    expect(grant).toEqual({
      account: GRANT_ID,
      identity: CLIENT_ID,
      token: 'fixture-bearer',
      expiresAt: EXPIRY_MS,
    });
  });

  it('accepts a rotated bearer for the same grant and rejects changed or legacy grants', () => {
    const before = {
      account: GRANT_ID,
      identity: CLIENT_ID,
      token: SHARING.access,
      expiresAt: EXPIRY_MS,
    };
    const active = {
      id: GRANT_ID,
      integrationID: 'openai',
      active: true,
      value: { ...SHARING, access: 'rotated-fixture' },
    };
    const resolve = (entry: typeof active): string =>
      resolveOpenCodeHostToken({
        before,
        capture: (args) => {
          expect(args).toEqual(['auth', 'export', 'openai', '--standalone']);
          return JSON.stringify([entry]);
        },
      });
    expect(resolve(active)).toBe('rotated-fixture');
    const replaced = { ...active, id: 'different-grant' };
    expect(() => resolve(replaced)).toThrow(HostGrantRejectedError);
    const legacy = { ...active, value: { ...SHARING, methodID: 'chatgpt-headless' } };
    expect(() => resolve(legacy)).toThrow('Sign in with ChatGPT');
  });

  it('rejects a profile when SQLite returns no active credential', () => {
    expect(() => readOpenCodeHostGrant(PROFILE, () => '')).toThrow(HostGrantRejectedError);
  });

  it('requires exactly one active OpenAI credential on every database read', () => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(
        'CREATE TABLE credential (id TEXT, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)',
      );
      const insert = database.prepare('INSERT INTO credential VALUES (?, ?, ?, 1, ?)');
      const value = JSON.stringify(SHARING);
      insert.run(GRANT_ID, 'openai', 1, value);
      insert.run('other-grant', 'openai', 0, value);
      insert.run('other-provider', 'unrelated', 1, value);
      const read = () =>
        readOpenCodeHostGrant(PROFILE, (_path, query) =>
          JSON.stringify(database.prepare(query).all()),
        );
      expect(read().account).toBe(GRANT_ID);

      database.exec("UPDATE credential SET active = 0 WHERE integration_id = 'openai'");
      expect(read).toThrow(HostGrantRejectedError);

      database.exec("UPDATE credential SET active = 1 WHERE integration_id = 'openai'");
      expect(read).toThrow(HostGrantRejectedError);
    } finally {
      database.close();
    }
  });
});
