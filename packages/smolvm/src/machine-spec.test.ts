import { describe, expect, it } from 'vite-plus/test';

import type { MachineNetworkSpec } from './machine-spec.ts';

import {
  createArgs,
  DEFAULT_MACHINE_SIZE,
  DISABLE_NETWORK_UPDATES,
  exactHostPattern,
  labelArgs,
  SMALL_MACHINE_SIZE,
} from './machine-spec.ts';

const RESTRICTED: MachineNetworkSpec = {
  mode: 'restricted',
  hosts: ['a.example.com', 'b.example.com'],
  deniedCidrs: ['10.0.0.0/8', 'fc00::/7'],
  credentials: [{ name: 'openai', env: 'OPENAI_API_KEY', host: 'a.example.com' }],
};

const mountSpec = (host: string, guest = '/abx/transcripts') => ({
  source: { image: 'node:24' },
  labels: {},
  network: { mode: 'off' } as const,
  mounts: [{ host, guest }],
});

describe('createArgs', () => {
  it('renders a default-sized restricted box with its bindings and labels', () => {
    const args = createArgs('darwin', 'abx-1', {
      source: { from: '/images/base.smolmachine' },
      labels: { 'agent-box.id': '1', 'agent-box.net': 'restricted' },
      network: RESTRICTED,
    });
    expect(args).toEqual([
      '--name',
      'abx-1',
      '--from',
      '/images/base.smolmachine',
      '--cpus',
      '4',
      '--mem',
      '4096',
      '--net',
      '--net-backend',
      'virtio-net',
      '--allow-host-pattern',
      'a.example.com',
      '--allow-host-pattern',
      'b.example.com',
      '--deny-cidr',
      '10.0.0.0/8',
      '--deny-cidr',
      'fc00::/7',
      '--credential',
      'openai=OPENAI_API_KEY@a.example.com',
      '--label',
      'agent-box.id=1',
      '--label',
      'agent-box.net=restricted',
    ]);
  });

  it('adds no network flag to an offline machine and honours an explicit size', () => {
    const args = createArgs('darwin', 'builder', {
      source: { image: 'node:24' },
      size: SMALL_MACHINE_SIZE,
      labels: { 'agent-box.image-build': 'builder' },
      network: { mode: 'off' },
    });
    expect(args).toEqual([
      '--name',
      'builder',
      '--image',
      'node:24',
      '--cpus',
      '2',
      '--mem',
      '1536',
      '--label',
      'agent-box.image-build=builder',
    ]);
  });

  it('shares each mount read-write and refuses paths the volume syntax cannot carry', () => {
    expect(createArgs('darwin', 'box', mountSpec('/Users/me/.agent-box/t 1/data'))).toContain(
      '/Users/me/.agent-box/t 1/data:/abx/transcripts',
    );
    for (const host of ['relative', '/a/../b', '/a/', '/', '/a:b', '/a,b', '/a\nb']) {
      expect(() => createArgs('darwin', 'box', mountSpec(host))).toThrow('machine mount');
    }

    expect(() => createArgs('darwin', 'box', mountSpec('/data', '/abx/./transcripts'))).toThrow(
      'machine mount',
    );
  });

  it('keeps the sizes agent boxes and short-lived machines have always used', () => {
    expect(DEFAULT_MACHINE_SIZE).toEqual({ cpus: 4, memoryMib: 4096 });
    expect(SMALL_MACHINE_SIZE).toEqual({ cpus: 2, memoryMib: 1536 });
  });
});

describe('update arguments', () => {
  it('sets one label per update', () => {
    expect(labelArgs('agent-box.ready', 'true')).toEqual(['--label', 'agent-box.ready=true']);
  });

  it('resets the allow list before removing the network', () => {
    expect(DISABLE_NETWORK_UPDATES).toEqual([['--net', '--reset-allow-list'], ['--no-net']]);
  });

  it('marks an exactly allowed host the way status output reports it', () => {
    expect(exactHostPattern('example.com')).toBe('=example.com');
  });
});
