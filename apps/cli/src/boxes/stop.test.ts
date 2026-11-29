import type { FakeSmolvm } from '@agent-box/smolvm/testing';

import { expectedNetEvidence } from '@agent-box/network/testing';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Stop } from './stop.fixture.ts';

import { sharedMounts } from './state.fixture.ts';
import { LOCK, makeBackend, makeBox, OFFLINE_POLICY, REPO_ID, statusFor } from './stop.fixture.ts';
import { stopBox } from './stop.ts';

describe('stopBox', () => {
  it('requires --force and force-stops an owned VM with staged host mounts', () => {
    const box = makeBox('mounted');
    const status = statusFor(box);
    const calls: Array<Stop> = [];
    const backend = makeBackend([status], calls);
    backend.networkEvidence = () => {
      const evidence = expectedNetEvidence(OFFLINE_POLICY, status, sharedMounts(status));
      return { ...evidence, configured: { ...evidence.configured, hostAttachments: true } };
    };

    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => stopBox(host(backend), box, { force: false })).toThrow('--force to force-stop');
      expect(calls).toEqual([]);

      stopBox(host(backend), box, { force: true });
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('Guest writes may remain unflushed'),
      );
      expect(calls).toEqual([{ name: status.name, force: true }]);
    } finally {
      stderr.mockRestore();
    }
  });

  it('force-stops an owned VM when network evidence cannot be read', () => {
    const box = makeBox('unavailable');
    const status = statusFor(box);
    const calls: Array<Stop> = [];
    const backend = makeBackend([status], calls);
    backend.networkEvidence = () => {
      throw new Error('Missing network evidence.');
    };

    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      stopBox(host(backend), box, { force: true });
      expect(calls).toEqual([{ name: status.name, force: true }]);
    } finally {
      stderr.mockRestore();
    }
  });

  it('leaves unrelated machines untouched even when stop is forced', () => {
    const box = makeBox('foreign');
    const status = statusFor(box);
    status.labels['agent-box.id'] = REPO_ID;
    const calls: Array<Stop> = [];
    const backend = makeBackend([status], calls);
    expect(() => stopBox(host(backend), box, { force: true })).toThrow('disk was preserved');
    expect(calls).toEqual([]);
  });
});

const host = (backend: FakeSmolvm) => ({
  backend,
  home: '/nonexistent',
  lock: LOCK,
});
