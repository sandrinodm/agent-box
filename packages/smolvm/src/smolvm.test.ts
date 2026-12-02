import { detectHostTarget } from '@agent-box/host-platform';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('./linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

import { createSmolvm } from './smolvm.ts';

describe('createSmolvm', () => {
  it('lists and inspects a missing Linux state root without initializing it', () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-query-'));
    const state = join(root, 'missing');
    const binary = join(root, 'smolvm');
    writeFileSync(binary, '#!/bin/sh\ntest "$1" = --version || exit 17\necho smolvm 1.38.2\n', {
      mode: 0o700,
    });
    vi.stubEnv('ABX_SMOLVM', binary);
    vi.stubEnv('ABX_SMOLVM_STATE_DIR', state);
    try {
      const backend = createSmolvm(detectHostTarget('linux', 'arm64'));
      expect(backend.list()).toEqual([]);
      expect(backend.status('abx-gone')).toBeUndefined();
      expect(existsSync(state)).toBe(false);
      mkdirSync(state, { mode: 0o700 });
      expect(backend.list()).toEqual([]);
      expect(backend.status('abx-gone')).toBeUndefined();
      expect(readdirSync(state)).toEqual([]);

      mkdirSync(join(state, '.cache/smolvm/vms/orphan'), { recursive: true });
      expect(() => backend.list()).toThrow('smolvm database is missing');
      expect(() => backend.status('abx-gone')).toThrow('smolvm database is missing');
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true });
    }
  });

  it('reports extra outbound grants and attachments independently of mount and port counts', () => {
    const directory = mkdtempSync(join(tmpdir(), 'abx-smolvm-test-'));
    const binary = join(directory, 'smolvm');
    const oldBinary = process.env.ABX_SMOLVM;
    const metadata = {
      name: 'report',
      state: 'running',
      network: true,
      credentials: [],
      labels: {},
      mounts: 0,
      shared_folders: [],
      ports: 0,
      allowed_hosts: ['=example.com'],
      allowed_cidrs: ['192.0.2.0/24'],
      disks: [{ read_only: true }],
    };
    const script = [
      '#!/bin/sh',
      'if test "$1" = --version; then echo smolvm 1.38.2; exit; fi',
      `cat <<'STATUS'\n${JSON.stringify(metadata)}\nSTATUS`,
    ].join('\n');

    try {
      writeFileSync(binary, script, { mode: 0o700 });
      process.env.ABX_SMOLVM = binary;
      const server = join(directory, '.local/share/smolvm/server');
      mkdirSync(server, { recursive: true, mode: 0o700 });
      writeFileSync(join(server, 'smolvm.db'), '');
      vi.stubEnv('ABX_SMOLVM_STATE_DIR', directory);
      const status = createSmolvm().status(metadata.name);
      expect(status?.hosts).toEqual(['=example.com']);
      expect(status?.additionalEgress).toBe(true);
      expect(status?.hostAttachments).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      if (oldBinary === undefined) {
        delete process.env.ABX_SMOLVM;
      } else {
        process.env.ABX_SMOLVM = oldBinary;
      }

      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('passes a rendered spec, single labels and the two-step network reset to smolvm', () => {
    const directory = mkdtempSync(join(tmpdir(), 'abx-smolvm-test-'));
    const binary = join(directory, 'smolvm');
    const log = join(directory, 'argv.log');
    const oldBinary = process.env.ABX_SMOLVM;
    const oldStateDir = process.env.ABX_SMOLVM_STATE_DIR;
    const script = [
      '#!/bin/sh',
      'if test "$1" = --version; then echo smolvm 1.38.2; exit; fi',
      `echo "$*" >> '${log}'`,
    ].join('\n');

    try {
      writeFileSync(binary, script, { mode: 0o700 });
      process.env.ABX_SMOLVM = binary;
      delete process.env.ABX_SMOLVM_STATE_DIR;
      const backend = createSmolvm();
      backend.create('abx-1', {
        source: { from: '/images/base.smolmachine' },
        labels: { 'agent-box.id': '1' },
        network: { mode: 'off' },
      });
      backend.setLabel('abx-1', 'agent-box.ready', 'true');
      backend.disableNetwork('abx-1');
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
        'machine create --name abx-1 --from /images/base.smolmachine --cpus 4 --mem 4096 ' +
          '--label agent-box.id=1',
        'machine update --name abx-1 --label agent-box.ready=true',
        'machine update --name abx-1 --net --reset-allow-list',
        'machine update --name abx-1 --no-net',
      ]);
    } finally {
      if (oldBinary === undefined) {
        delete process.env.ABX_SMOLVM;
      } else {
        process.env.ABX_SMOLVM = oldBinary;
      }

      if (oldStateDir !== undefined) {
        process.env.ABX_SMOLVM_STATE_DIR = oldStateDir;
      }

      rmSync(directory, { recursive: true, force: true });
    }
  });
});
