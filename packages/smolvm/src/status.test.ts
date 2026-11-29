import { describe, expect, it } from 'vite-plus/test';

import { decodeStatus, isMissingMachine } from './status.ts';

const REPORT = {
  name: 'abx-1',
  state: 'stopped',
  network: true,
  credentials: [{ name: 'openai', env_var: 'OPENAI_API_KEY', hosts: ['api.openai.com'] }],
  labels: { 'agent-box.id': '1', unrelated: 'x' },
  mounts: 0,
  shared_folders: [],
  ports: 0,
  allowed_host_patterns: ['=api.openai.com'],
};

describe('decodeStatus', () => {
  it('keeps managed labels, exact hosts and plain credential bindings', () => {
    expect(decodeStatus(REPORT)).toEqual({
      name: 'abx-1',
      state: 'stopped',
      reportedState: 'stopped',
      network: true,
      mounts: 0,
      sharedFolders: [],
      ports: 0,
      labels: { 'agent-box.id': '1' },
      hosts: ['=api.openai.com'],
      credentials: [
        { name: 'openai', env: 'OPENAI_API_KEY', hosts: ['api.openai.com'], extraAuthority: false },
      ],
      additionalEgress: false,
      hostAttachments: false,
    });
  });

  it.each([
    ['Darwin', '/Users/me/t'],
    ['Linux', '/home/me/t'],
  ])('decodes %s shared folders and marks entries with unknown fields', (_, host) => {
    const share = { host, guest: '/abx/transcripts', mode: 'rw' };
    const status = decodeStatus({
      ...REPORT,
      mounts: 2,
      shared_folders: [share, { ...share, mode: 'staged', cache: true }],
    });
    expect(status.sharedFolders).toEqual([share, { ...share, mode: 'unexpected' }]);
    expect(status.hostAttachments).toBe(false);
    expect(() => decodeStatus({ ...REPORT, shared_folders: [{ host: '/h' }] })).toThrow(
      'invalid machine metadata',
    );
  });

  it('decodes any state it does not act on to unknown and keeps the reported text', () => {
    for (const state of ['Stopped', 'RUNNING', 'paused', '']) {
      const status = decodeStatus({ ...REPORT, state });
      expect(status.state).toBe('unknown');
      expect(status.reportedState).toBe(state);
    }
  });

  it('flags credentials that grant more than a bearer for one host', () => {
    const header = { ...REPORT.credentials[0], set_header: 'x-api-key' };
    const body = { ...REPORT.credentials[0], body: true };
    const customBody = { ...REPORT.credentials[0], body: 'json' };
    const benignBody = { ...REPORT.credentials[0], body: false };
    const status = decodeStatus({ ...REPORT, credentials: [header, body, customBody, benignBody] });
    expect(status.credentials.map((credential) => credential.extraAuthority)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('flags published sockets and host proxy egress in status output', () => {
    const withSocket = decodeStatus({ ...REPORT, published_sockets: ['/run/a.sock:/run/b.sock'] });
    const withProxy = decodeStatus({ ...REPORT, use_host_proxy: true });
    expect(withSocket.hostAttachments).toBe(true);
    expect(withProxy.additionalEgress).toBe(true);
  });

  it('rejects reports with missing or mistyped fields', () => {
    const invalid = [
      null,
      [],
      { ...REPORT, name: 1 },
      { ...REPORT, state: undefined },
      { ...REPORT, network: 'true' },
      { ...REPORT, labels: [] },
      { ...REPORT, labels: { 'agent-box.id': 1 } },
      { ...REPORT, credentials: {} },
      { ...REPORT, credentials: [{ name: 'openai' }] },
      { ...REPORT, mounts: '0' },
      { ...REPORT, ports: -1 },
      { ...REPORT, ports: 1.5 },
      { ...REPORT, shared_folders: undefined },
      { ...REPORT, shared_folders: null },
      { ...REPORT, mounts: 1, shared_folders: [] },
      { ...REPORT, allowed_hosts: 'example.com' },
      { ...REPORT, allowed_host_patterns: [1] },
    ];
    for (const report of invalid) {
      expect(() => decodeStatus(report)).toThrow('invalid machine metadata');
    }
  });
});

describe('isMissingMachine', () => {
  it('recognizes only the structured not-found error', () => {
    expect(isMissingMachine('{"error":{"code":"NOT_FOUND"}}')).toBe(true);
    expect(isMissingMachine('{"error":{"code":"INTERNAL"}}')).toBe(false);
    expect(isMissingMachine('machine not found')).toBe(false);
  });
});
