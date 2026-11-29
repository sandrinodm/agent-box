import type { FakeStatus } from '@agent-box/smolvm/testing';

import { describe, expect, it } from 'vite-plus/test';

import { expectedNetEvidence } from './evidence.fixture.ts';
import { machineNetwork, networkPolicy } from './policy.ts';
import { verifyNetwork } from './verify.ts';

describe('machineNetwork', () => {
  it('keeps offline creation free of network-enabling options', () => {
    expect(machineNetwork(networkPolicy('off', []))).toEqual({ mode: 'off' });
    expect(() =>
      machineNetwork(networkPolicy('off', []), [
        { name: 'example', env: 'TEST_TOKEN', host: 'example.com' },
      ]),
    ).toThrow('offline');
  });

  it('requires exact DNS names and denies private networks for restricted boxes', () => {
    expect(() => networkPolicy('restricted', [])).toThrow('at least one');
    expect(() => networkPolicy('restricted', ['*.example.com'])).toThrow('exact DNS names');
    const network = machineNetwork(networkPolicy('restricted', ['example.com']));
    expect(network).toMatchObject({ mode: 'restricted', hosts: ['example.com'], credentials: [] });
    expect(network).toMatchObject({
      deniedCidrs: expect.arrayContaining(['127.0.0.0/8', '100.64.0.0/10', 'fc00::/7']),
    });
  });
});

describe('machineNetwork bindings', () => {
  const policy = networkPolicy('restricted', ['example.com']);

  it('normalizes the endpoint and passes the full deny list to the backend', () => {
    const network = machineNetwork(policy, [
      { name: 'example', env: 'TEST_TOKEN', host: 'EXAMPLE.com' },
    ]);
    expect(network).toMatchObject({
      credentials: [{ name: 'example', env: 'TEST_TOKEN', host: 'example.com' }],
    });
    expect(expectedNetEvidence(policy, restrictedStatus('created')).configured.deniedCidrs).toEqual(
      network.mode === 'restricted' ? [...network.deniedCidrs] : [],
    );
  });

  it('rejects an endpoint outside the allowed hosts and malformed names', () => {
    const binding = { name: 'example', env: 'TEST_TOKEN', host: 'example.com' };
    expect(() => machineNetwork(policy, [{ ...binding, host: 'other.example.com' }])).toThrow(
      'missing from the allowed hosts',
    );
    expect(() => machineNetwork(policy, [{ ...binding, name: '--flag' }])).toThrow(
      'Invalid credential binding',
    );
    expect(() => machineNetwork(policy, [{ ...binding, env: 'lower' }])).toThrow(
      'Invalid credential binding',
    );
  });
});

describe('verifyNetwork', () => {
  it('rejects wildcard access and mismatched credential authority', () => {
    const expected = networkPolicy('restricted', ['example.com']);
    const status = restrictedStatus('created');
    const backend = { networkEvidence: () => expectedNetEvidence(expected, status) };
    expect(() =>
      verifyNetwork(backend, status, { policy: expected, bindings: [], mounts: [] }),
    ).not.toThrow();
    expect(() =>
      verifyNetwork(
        backend,
        { ...status, hosts: ['example.com'] },
        { policy: expected, bindings: [], mounts: [] },
      ),
    ).toThrow('policy');
    expect(() =>
      verifyNetwork(
        backend,
        { ...status, ports: 1 },
        { policy: expected, bindings: [], mounts: [] },
      ),
    ).toThrow('ports');
    expect(() =>
      verifyNetwork(
        backend,
        { ...status, hostAttachments: true },
        { policy: expected, bindings: [], mounts: [] },
      ),
    ).toThrow('ports');
    expect(() =>
      verifyNetwork(
        backend,
        { ...status, additionalEgress: true },
        { policy: expected, bindings: [], mounts: [] },
      ),
    ).toThrow('policy');
    const credentials = [
      { name: 'test', env: 'TEST_TOKEN', hosts: ['example.com'], extraAuthority: false },
    ];
    expect(() =>
      verifyNetwork(
        backend,
        { ...status, credentials },
        { policy: expected, bindings: [], mounts: [] },
      ),
    ).toThrow('Credential bindings');
  });

  it('checks the persisted backend and complete deny list before startup', () => {
    const policy = networkPolicy('restricted', ['example.com']);
    const status = restrictedStatus('stopped');
    const evidence = expectedNetEvidence(policy, status);
    const withoutDenies = {
      ...evidence,
      configured: { ...evidence.configured, deniedCidrs: [] },
    };
    const wrongBackend = {
      ...evidence,
      configured: { ...evidence.configured, backend: 'tsi' },
    };

    expect(() =>
      verifyNetwork({ networkEvidence: () => evidence }, status, {
        policy,
        bindings: [],
        mounts: [],
      }),
    ).not.toThrow();
    for (const invalid of [withoutDenies, wrongBackend]) {
      expect(() =>
        verifyNetwork({ networkEvidence: () => invalid }, status, {
          policy,
          bindings: [],
          mounts: [],
        }),
      ).toThrow('policy');
    }
  });

  it('accepts smolvm’s dotted-decimal representation of the IPv4-mapped deny range', () => {
    const policy = networkPolicy('restricted', ['example.com']);
    const status = restrictedStatus('created');
    const evidence = expectedNetEvidence(policy, status);
    const deniedCidrs = evidence.configured.deniedCidrs.map((range) =>
      range === '::ffff:0:0/96' ? '::ffff:0.0.0.0/96' : range,
    );
    const networkEvidence = () => ({
      ...evidence,
      configured: { ...evidence.configured, deniedCidrs },
    });
    expect(() =>
      verifyNetwork({ networkEvidence }, status, { policy, bindings: [], mounts: [] }),
    ).not.toThrow();
  });

  it('requires the running machine to report the effective backend and deny rules', () => {
    const policy = networkPolicy('restricted', ['example.com']);
    const status = restrictedStatus('running');
    const evidence = expectedNetEvidence(policy, status);
    const missingRuntime = { ...evidence, running: undefined };
    const wrongRuntime = {
      ...evidence,
      running: { ...evidence.configured, backend: 'host' },
    };
    const missingDenies = {
      ...evidence,
      running: { ...evidence.configured, deniedCidrs: [] },
    };
    for (const invalid of [missingRuntime, wrongRuntime, missingDenies]) {
      expect(() =>
        verifyNetwork({ networkEvidence: () => invalid }, status, {
          policy,
          bindings: [],
          mounts: [],
        }),
      ).toThrow('policy');
    }
  });
});

describe.each([
  ['Darwin', '/Users/me'],
  ['Linux', '/home/me'],
])('verifyNetwork mounts under a %s home', (_, home) => {
  const policy = networkPolicy('restricted', ['example.com']);
  const mount = { host: home + '/.agent-box/transcripts/data', guest: '/abx/transcripts' };
  const mounted = (state: 'created' | 'running' | 'stopped'): FakeStatus => ({
    ...restrictedStatus(state),
    mounts: 1,
    sharedFolders: [{ ...mount, mode: 'rw' }],
  });

  it('accepts exactly the recorded read-write mount in status, record and launch config', () => {
    for (const state of ['created', 'running', 'stopped'] as const) {
      const status = mounted(state);
      const backend = { networkEvidence: () => expectedNetEvidence(policy, status, [mount]) };
      expect(() =>
        verifyNetwork(backend, status, { policy, bindings: [], mounts: [mount] }),
      ).not.toThrow();
    }
  });

  it('rejects a mount the box did not record, and a missing or altered one', () => {
    const status = mounted('running');
    const evidence = expectedNetEvidence(policy, status, [mount]);
    const backend = { networkEvidence: () => evidence };
    expect(() => verifyNetwork(backend, status, { policy, bindings: [], mounts: [] })).toThrow(
      'host mounts',
    );

    const other = { ...mount, host: home };
    expect(() => verifyNetwork(backend, status, { policy, bindings: [], mounts: [other] })).toThrow(
      'host mounts',
    );

    const cases: Array<FakeStatus> = [
      { ...status, mounts: 2 },
      { ...status, sharedFolders: [{ ...mount, mode: 'ro' }] },
      { ...status, sharedFolders: [{ ...mount, mode: 'unexpected' }] },
      { ...status, sharedFolders: [{ ...mount, mode: 'rw', guest: '/home/agent' }] },
      { ...status, mounts: 0, sharedFolders: [] },
    ];
    for (const invalid of cases) {
      expect(() =>
        verifyNetwork(backend, invalid, { policy, bindings: [], mounts: [mount] }),
      ).toThrow('host mounts');
    }
  });

  it('compares the persisted and running mount lists too', () => {
    const status = mounted('running');
    const evidence = expectedNetEvidence(policy, status, [mount]);
    const extra = { host: home, guest: '/mnt' };
    const records = [
      { ...evidence, configured: { ...evidence.configured, mounts: [] } },
      { ...evidence, running: { ...evidence.configured, hosts: [], mounts: [mount, extra] } },
    ];
    for (const invalid of records) {
      expect(() =>
        verifyNetwork({ networkEvidence: () => invalid }, status, {
          policy,
          bindings: [],
          mounts: [mount],
        }),
      ).toThrow('host mounts');
    }
  });
});

const restrictedStatus = (state: 'created' | 'running' | 'stopped'): FakeStatus => ({
  name: 'test',
  state,
  reportedState: state,
  labels: {},
  network: true,
  hosts: ['=example.com'],
  mounts: 0,
  sharedFolders: [],
  ports: 0,
  credentials: [],
  additionalEgress: false,
  hostAttachments: false,
});
