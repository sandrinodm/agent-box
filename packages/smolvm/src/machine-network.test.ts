import * as platform from '@agent-box/host-platform';
import { detectHostTarget } from '@agent-box/host-platform';
import * as childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

// Machine protocol fixtures run a synthetic shell implementation of smolvm.
vi.mock('./linux-install.ts', () => ({ checkLinuxInstall: () => {} }));

vi.mock('node:child_process', { spy: true });
vi.mock('@agent-box/host-platform', { spy: true });
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { SmolvmHostLayout } from './host-layout.ts';

import { checkStateDirectories, probeBackend } from './backend.ts';
import { readMachineNetwork } from './machine-network.ts';
import { createSmolvm } from './smolvm.ts';
import { decodeStatus } from './status.ts';

const NETWORK = {
  network: true,
  network_backend: 'virtio-net',
  egress_rules: [{ cidr: '127.0.0.0/8', action: 'deny' }],
};
const NAME = 'policy-test';
const PRIVATE_SENTINEL = 'abx-test-not-a-public-field';

const DARWIN = detectHostTarget('darwin', 'arm64');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const LAYOUTS = [
  {
    label: 'Darwin',
    target: DARWIN,
    accountHome: '/Users/me',
    recordOwnership: {},
    launchOwnership: {},
    database: 'Library/Application Support/smolvm/server/smolvm.db',
    vms: 'Library/Caches/smolvm/vms',
    path: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/opt/homebrew/opt/e2fsprogs/sbin:/usr/local/bin',
  },
  {
    label: 'Linux',
    target: detectHostTarget('linux', 'x64'),
    accountHome: '/home/me',
    recordOwnership: { mount_owners: [[0, 1000, 1000]] },
    launchOwnership: { recorded_ownership: true, owner: [1000, 1000] },
    database: '.local/share/smolvm/server/smolvm.db',
    vms: '.cache/smolvm/vms',
    path: '/usr/bin:/bin:/usr/sbin:/sbin',
  },
];

describe.each(LAYOUTS)(
  '$label smolvm evidence paths',
  ({ target, database, vms, path, launchOwnership }) => {
    it.each(['home', 'stateDir'])('locates persisted and running evidence under %s', (base) => {
      const directory = mkdtempSync(join(realpathSync(tmpdir()), 'abx-evidence-'));
      const home = join(directory, 'home');
      const state = join(directory, 'state');
      const root = base === 'home' ? home : state;
      const binary = join(directory, 'smolvm');
      try {
        for (const fixtureRoot of [home, state]) {
          const configured = { network: false, dns_filter_hosts: [fixtureRoot] };
          writeRecord(join(fixtureRoot, database), configured);
          const dir = join(fixtureRoot, vms, 'disposable-vm');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'name'), NAME);
          const mounts = [
            {
              ...launchOwnership,
              source: fixtureRoot,
              target: '/guest',
              read_only: false,
              staged: false,
            },
          ];
          const config = { version: 1, mounts, ports: [], resources: NETWORK };
          writeFileSync(join(dir, 'agent.config.json'), JSON.stringify(config));
        }

        // Model the engine's data-dir lookup using only its own argv and environment.
        writeFileSync(
          binary,
          [
            '#!/bin/sh',
            'if [ "$1" = --version ]; then echo "smolvm 1.37.7"; exit 0; fi',
            'root=$HOME',
            'if [ "$3" = --state-dir ]; then root=$4; fi',
            `echo "$root/${vms}/disposable-vm"`,
          ].join('\n'),
          { mode: 0o700 },
        );
        vi.spyOn(platform, 'currentAccount').mockReturnValue({ ...os.userInfo(), homedir: home });
        for (const variable of ['XDG_DATA_HOME', 'XDG_CACHE_HOME', 'ABX_HOME', 'HOME']) {
          vi.stubEnv(variable, join(directory, variable));
        }

        vi.stubEnv('ABX_SMOLVM', binary);
        vi.stubEnv('ABX_SMOLVM_STATE_DIR', base === 'home' ? undefined : state);

        const spawn = vi.spyOn(childProcess, 'spawnSync');
        const probe = probeBackend(target);
        const env = { HOME: home, PATH: path, LANG: 'C.UTF-8' };
        expect(spawn.mock.calls).toEqual([
          [binary, ['--version'], expect.objectContaining({ env })],
        ]);
        spawn.mockClear();
        vi.stubEnv('ABX_SMOLVM_STATE_DIR', base === 'home' ? state : undefined);
        vi.stubEnv('ABX_SMOLVM', join(directory, 'other-binary'));
        const status = decodeStatus({
          name: NAME,
          state: 'running',
          labels: {},
          network: false,
          credentials: [],
          mounts: 0,
          shared_folders: [],
          ports: 0,
        });
        const evidence = createSmolvm(target, probe).networkEvidence(status);
        expect(evidence.configured.network).toBe(false);
        expect(evidence.configured.hosts).toEqual([root]);
        expect(evidence.running?.backend).toBe('virtio-net');
        expect(evidence.running?.mounts).toEqual([{ host: root, guest: '/guest' }]);
        expect(spawn.mock.calls).toEqual([
          [
            '/usr/bin/sqlite3',
            [
              '-batch',
              '-readonly',
              '-safe',
              '-init',
              '/dev/null',
              '-noheader',
              '-list',
              join(root, database),
              expect.stringContaining('FROM vms'),
            ],
            {
              cwd: '/',
              env: { LANG: 'C.UTF-8' },
              encoding: 'utf8',
              timeout: 5000,
              maxBuffer: 64 * 1024,
            },
          ],
          [
            binary,
            base === 'stateDir'
              ? ['machine', 'data-dir', '--state-dir', root, '--name', NAME]
              : ['machine', 'data-dir', '--name', NAME],
            expect.objectContaining({ cwd: '/', env }),
          ],
        ]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  },
);

describe.each(LAYOUTS)('$label readMachineNetwork', (fixture) => {
  const { accountHome, recordOwnership, launchOwnership } = fixture;

  it('reads the persisted policy and projects only public config fields', () => {
    withFixture(fixture, (layout, dataDirectory) => {
      const observed = readMachineNetwork({ name: NAME, ...layout, running: false, dataDirectory });
      expect(observed.configured).toEqual({
        network: true,
        backend: 'virtio-net',
        hosts: ['=example.com'],
        deniedCidrs: ['127.0.0.0/8'],
        additionalEgress: false,
        hostAttachments: true,
        mounts: [],
      });
      expect(observed.running).toBeUndefined();
      expect(JSON.stringify(observed)).not.toContain(PRIVATE_SENTINEL);
    });
  });

  it('distinguishes the effective launch config from the persisted settings', () => {
    withFixture(fixture, (layout, dataDirectory) => {
      const resources = { ...NETWORK, network_backend: 'tsi', egress_rules: [] };
      const config = { version: 1, mounts: [], ports: [], resources };
      writeFileSync(join(dataDirectory(), 'agent.config.json'), JSON.stringify(config));

      const observed = readMachineNetwork({ name: NAME, ...layout, running: true, dataDirectory });
      expect(observed.configured.backend).toBe('virtio-net');
      expect(observed.configured.deniedCidrs).toEqual(['127.0.0.0/8']);
      expect(observed.running?.backend).toBe('tsi');
      expect(observed.running?.deniedCidrs).toEqual([]);
    });
  });

  it('reads read-write mounts from the record and the launch config', () => {
    const mount = { host: accountHome + '/t/data', guest: '/abx/transcripts' };
    const record = { ...recordOwnership, mounts: [[mount.host, mount.guest, false]] };
    withFixture(
      fixture,
      (layout, dataDirectory) => {
        const launch = {
          ...launchOwnership,
          source: mount.host,
          target: mount.guest,
          read_only: false,
          staged: false,
        };
        const config = { version: 1, mounts: [launch], ports: [], resources: NETWORK };
        writeFileSync(join(dataDirectory(), 'agent.config.json'), JSON.stringify(config));

        const observed = readMachineNetwork({
          name: NAME,
          ...layout,
          running: true,
          dataDirectory,
        });
        expect(observed.configured.mounts).toEqual([mount]);
        expect(observed.running?.mounts).toEqual([mount]);
        expect(observed.running?.hostAttachments).toBe(false);
      },
      record,
    );
  });

  it('refuses mounts that are read-only, staged or carry unknown fields', () => {
    const recordMounts = [
      [['/h', '/g', true]],
      [['/h', '/g', false, 'extra']],
      [{ host: '/h', guest: '/g' }],
    ];
    for (const mounts of recordMounts) {
      withFixture(
        fixture,
        (layout, dataDirectory) => {
          expect(() =>
            readMachineNetwork({ name: NAME, ...layout, running: false, dataDirectory }),
          ).toThrow('Could not verify');
        },
        { ...recordOwnership, mounts },
      );
    }

    const plain = {
      ...launchOwnership,
      source: '/h',
      target: '/g',
      read_only: false,
      staged: false,
    };
    const launchMounts = [
      { ...plain, staged: true },
      { ...plain, read_only: true },
      { ...plain, tag: 'x' },
    ];
    for (const launch of launchMounts) {
      withFixture(fixture, (layout, dataDirectory) => {
        const config = { version: 1, mounts: [launch], ports: [], resources: NETWORK };
        writeFileSync(join(dataDirectory(), 'agent.config.json'), JSON.stringify(config));
        expect(() =>
          readMachineNetwork({ name: NAME, ...layout, running: true, dataDirectory }),
        ).toThrow('Could not verify');
      });
    }
  });

  it('rejects sibling directories, nested directories and symlink escapes with readable configs', () => {
    withFixture(fixture, (layout, dataDirectory) => {
      const sibling = join(dirname(layout.vmRunRoot), 'vms-other', 'disposable-vm');
      const otherMachine = join(layout.vmRunRoot, 'other-id');
      const nested = join(dataDirectory(), 'nested');
      const config = JSON.stringify({ version: 1, mounts: [], ports: [], resources: NETWORK });
      for (const dir of [sibling, nested, otherMachine]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'name'), dir === otherMachine ? 'other-machine' : NAME);
        writeFileSync(join(dir, 'agent.config.json'), config);
      }

      const linked = join(layout.vmRunRoot, 'linked');
      symlinkSync(sibling, linked);
      symlinkSync(join(sibling, 'agent.config.json'), join(dataDirectory(), 'agent.config.json'));
      for (const dir of [sibling, nested, otherMachine, linked, dataDirectory()]) {
        expect(() =>
          readMachineNetwork({
            ...layout,
            name: NAME,
            running: true,
            dataDirectory: () => dir,
          }),
        ).toThrow('Could not verify');
      }
    });
  });

  it.each(['databasePath', 'vmRunRoot'] as const)('refuses redirection of %s', (key) => {
    withFixture(fixture, (layout, dataDirectory) => {
      const moved = join(layout.stateRoot, 'other');
      writeFileSync(
        join(dataDirectory(), 'agent.config.json'),
        JSON.stringify({
          version: 1,
          mounts: [],
          ports: [],
          resources: NETWORK,
        }),
      );
      renameSync(layout[key], moved);
      symlinkSync(moved, layout[key]);
      expect(() =>
        readMachineNetwork({ ...layout, name: NAME, running: true, dataDirectory }),
      ).toThrow('Could not verify');
    });
  });

  it('flags egress grants and misplaced ownership in launch resources', () => {
    withFixture(fixture, (layout, dataDirectory) => {
      for (const patch of [
        { allowed_cidrs: ['192.0.2.0/24'] },
        { allow_private: true },
        { allow_udp: true },
        { use_host_proxy: true },
      ]) {
        const config = {
          version: 1,
          mounts: [],
          ports: [],
          resources: { ...NETWORK, ...patch },
        };
        writeFileSync(join(dataDirectory(), 'agent.config.json'), JSON.stringify(config));
        const observed = readMachineNetwork({
          name: NAME,
          ...layout,
          running: true,
          dataDirectory,
        });
        expect(observed.running?.additionalEgress).toBe(true);
      }

      const misplaced = {
        version: 1,
        mounts: [],
        ports: [],
        resources: { ...NETWORK, recorded_ownership: true },
      };
      writeFileSync(join(dataDirectory(), 'agent.config.json'), JSON.stringify(misplaced));
      expect(() =>
        readMachineNetwork({ name: NAME, ...layout, running: true, dataDirectory }),
      ).toThrow('Could not verify');
    });
  });

  it('fails closed when launch or runtime evidence is missing', () => {
    withFixture(fixture, (layout, dataDirectory) => {
      expect(() =>
        readMachineNetwork({ name: 'other', ...layout, running: false, dataDirectory }),
      ).toThrow('Could not verify');
      expect(() =>
        readMachineNetwork({ name: NAME, ...layout, running: true, dataDirectory }),
      ).toThrow('Could not verify');
    });
  });
});

describe('Linux evidence file permissions', () => {
  const linux = LAYOUTS.find((layout) => layout.target.os === 'linux')!;

  it('reads the committed policy from a private SQLite write-ahead log', () => {
    withFixture(linux, (layout, dataDirectory) => {
      const database = new DatabaseSync(layout.databasePath);
      try {
        database.exec('PRAGMA journal_mode=WAL');
        database.exec(
          "UPDATE vms SET data=json_set(CAST(data AS TEXT), '$.network_backend', 'tsi')",
        );
        expect(existsSync(layout.databasePath + '-wal')).toBe(true);
        expect(existsSync(layout.databasePath + '-shm')).toBe(true);
        expect(checkStateDirectories(layout)).toBe(true);
        const evidence = readMachineNetwork({
          ...layout,
          name: NAME,
          running: false,
          dataDirectory,
        });
        expect(evidence.configured.backend).toBe('tsi');
      } finally {
        database.close();
      }
    });
  });

  it.each(['', '-journal', '-wal', '-shm'])(
    'refuses a writable smolvm.db%s before invoking SQLite',
    (suffix) => {
      withFixture(linux, (layout, dataDirectory) => {
        const evidence = layout.databasePath + suffix;
        if (suffix !== '') {
          writeFileSync(evidence, '');
        }

        chmodSync(evidence, 0o606);
        const spawn = vi.spyOn(childProcess, 'spawnSync');
        expect(() => checkStateDirectories(layout)).toThrow('safe from other writers');
        expect(() =>
          readMachineNetwork({ ...layout, name: NAME, running: false, dataDirectory }),
        ).toThrow('Could not verify');
        expect(spawn).not.toHaveBeenCalled();
      });
    },
  );

  it.each(['directory', 'name', 'agent.config.json'])(
    'refuses running evidence with writable %s and accepts it once private',
    (entry) => {
      withFixture(linux, (layout, dataDirectory) => {
        const dir = dataDirectory();
        const config = { version: 1, mounts: [], ports: [], resources: NETWORK };
        writeFileSync(join(dir, 'agent.config.json'), JSON.stringify(config));
        const path = entry === 'directory' ? dir : join(dir, entry);
        chmodSync(path, entry === 'directory' ? 0o707 : 0o606);
        const read = () =>
          readMachineNetwork({ ...layout, name: NAME, running: true, dataDirectory });
        expect(read).toThrow('Could not verify');
        chmodSync(path, entry === 'directory' ? 0o700 : 0o600);
        expect(read().running?.backend).toBe('virtio-net');
      });
    },
  );
});

type FixtureRecord = Partial<{
  network: boolean;
  dns_filter_hosts: Array<string>;
  mounts: Array<unknown>;
  mount_owners: Array<Array<number>>;
}>;

const withFixture = (
  fixture: (typeof LAYOUTS)[number],
  run: (layout: SmolvmHostLayout, dataDirectory: () => string) => void,
  overrides: FixtureRecord = {},
): void => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-network-test-'));
  try {
    const layout: SmolvmHostLayout = {
      os: fixture.target.os,
      stateRoot: root,
      stateDir: root,
      env: { HOME: root, PATH: fixture.path, LANG: 'C.UTF-8' },
      databasePath: join(root, fixture.database),
      vmRunRoot: join(root, fixture.vms),
      sqliteBinary: '/usr/bin/sqlite3',
    };
    const dir = join(layout.vmRunRoot, 'disposable-vm');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'name'), NAME);
    writeRecord(layout.databasePath, overrides);
    run(layout, () => dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const writeRecord = (db: string, overrides: FixtureRecord): void => {
  mkdirSync(dirname(db), { recursive: true });
  const record = {
    ...NETWORK,
    dns_filter_hosts: ['=example.com'],
    mounts: [],
    ports: [],
    staged_mounts: [{ host_path: PRIVATE_SENTINEL }],
    env: [PRIVATE_SENTINEL],
    ...overrides,
  };
  const sql = [
    'CREATE TABLE vms(name TEXT PRIMARY KEY NOT NULL, data BLOB NOT NULL);',
    `INSERT INTO vms VALUES ('${NAME}', CAST('${JSON.stringify(record).replaceAll("'", "''")}' AS BLOB));`,
  ].join('\n');
  execFileSync('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', db, sql]);
};
