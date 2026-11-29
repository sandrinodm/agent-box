import type { FakeVm } from '@agent-box/smolvm/testing';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { Box } from '../state.ts';

import { LOCK } from '../../lock.fixture.ts';
import { openGuestProfile, stopGuestProfile } from './guest-profile.ts';

const roots: Array<string> = [];
const token = (s: string): string => Buffer.from(s).toString('base64');
const idle = (): void => {};

afterEach(() => {
  for (const path of roots.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const context = () => {
  const home = mkdtempSync(join(tmpdir(), 'abx-google-profile-'));
  roots.push(home);
  return { home, lock: LOCK };
};

const fixture = (id: string) => {
  const box: Box = {
    id,
    version: 1,
    workspaceId: id,
    name: id,
    workspacePath: '/src/app',
    base: '',
    template: '',
    sessions: [],
    agents: ['agy'],
    bindings: [],
    ready: true,
    loginProfile: 'personal',
    network: { mode: 'restricted', hosts: ['accounts.google.com'] },
    auth: [{ agent: 'agy', provider: 'google', mode: 'account', from: 'native://guest' }],
    transcripts: '/abx-test/transcripts',
  };
  const guest = { data: '', failWrite: false, running: false };
  const vm: FakeVm = {
    exec: (_args, options) => {
      if (options?.stdin !== undefined) {
        if (guest.failWrite) {
          return { code: 1, stdout: '', stderr: 'private output' };
        }

        guest.data = options.stdin;
        return { code: 0, stdout: '', stderr: '' };
      }

      return { code: 0, stdout: guest.data, stderr: '' };
    },
    start: () => {
      guest.running = true;
    },
    stop: () => {
      guest.running = false;
    },
    copyTo: () => {
      throw Error();
    },
    refreshCredential: () => {
      throw Error();
    },
    removeCredential: () => {
      throw Error();
    },
    copyFrom: () => {
      throw Error();
    },
    invocation: () => {
      throw Error();
    },
  };
  return {
    guest,
    box,
    vm,
    get running() {
      return guest.running;
    },
    startVerified: () => vm.start(),
  };
};

describe('named guest login profiles', () => {
  it('exclusively hands off refreshed credentials across repositories and propagates logout', () => {
    const ctx = context();
    const a = fixture('a');
    const b = fixture('b');
    openGuestProfile(ctx, a);
    a.guest.data = token('initial');
    expect(() => openGuestProfile(ctx, b)).toThrow('in use');
    expect(b.running).toBe(false);
    stopGuestProfile(ctx, a, idle);
    expect(a.guest.data).toBe('');
    expect(statSync(join(ctx.home, 'profiles/guest/agy/personal/profile.json')).mode & 0o777).toBe(
      0o600,
    );
    openGuestProfile(ctx, b);
    expect(b.guest.data).toBe(token('initial'));
    b.guest.data = token('renewed');
    b.guest.running = false;
    openGuestProfile(ctx, b);
    expect(b.guest.data).toBe(token('renewed'));
    stopGuestProfile(ctx, b, idle);
    openGuestProfile(ctx, a);
    expect(a.guest.data).toBe(token('renewed'));
    a.guest.data = '';
    stopGuestProfile(ctx, a, idle);
    openGuestProfile(ctx, b);
    expect(b.guest.data).toBe('');
  });

  it('keeps the last credential and exclusive owner through failed installation and interrupted return', () => {
    const ctx = context();
    const a = fixture('a');
    const b = fixture('b');
    openGuestProfile(ctx, a);
    a.guest.data = token('grant');
    a.guest.failWrite = true;
    expect(() => stopGuestProfile(ctx, a, () => {})).toThrow('reservation');
    expect(() => openGuestProfile(ctx, b)).toThrow('in use');
    expect(() => openGuestProfile(ctx, a)).toThrow('Finish returning');
    a.guest.failWrite = false;
    a.guest.running = false;
    stopGuestProfile(ctx, a, () => {});
    b.guest.failWrite = true;
    expect(() => openGuestProfile(ctx, b)).toThrow('reservation');
    expect(() => openGuestProfile(ctx, a)).toThrow('in use');
    b.guest.failWrite = false;
    openGuestProfile(ctx, b);
    expect(b.guest.data).toBe(token('grant'));
  });

  it('refuses to install a profile with mismatched provider metadata', () => {
    const ctx = context();
    const first = fixture('a');
    openGuestProfile(ctx, first);
    first.guest.data = token('grant');
    stopGuestProfile(ctx, first, () => {});
    const path = join(ctx.home, 'profiles/guest/agy/personal/profile.json');
    const profile = decodeJson(readFileSync(path, 'utf8'));
    if (!isRecord(profile) || !isRecord(profile.scope)) {
      throw new Error('Expected stored guest profile with scope metadata.');
    }

    profile.scope.provider = 'other';
    writeFileSync(path, JSON.stringify(profile));
    const second = fixture('b');
    expect(() => openGuestProfile(ctx, second)).toThrow('different login selection');
    expect(second.guest.running).toBe(false);
    expect(second.guest.data).toBe('');
  });

  it('requires explicit authority before exposing a credential', () => {
    const ctx = context();
    const a = fixture('a');
    a.box.agents.push('codex');
    expect(() => openGuestProfile(ctx, a)).toThrow('one explicitly selected agent');
    expect(a.running).toBe(false);
  });
});
