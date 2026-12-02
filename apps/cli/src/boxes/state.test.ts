import type { FakeStatus } from '@agent-box/smolvm/testing';

import { networkPolicy } from '@agent-box/network';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { Box } from './state.ts';

import { hexPrefix } from '../workspaces/identity.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { boxLabels, machineName, reconcileBox } from './machine.ts';
import { ensureTestWorkspace, storeBox, writeRawBox } from './state.fixture.ts';
import {
  archiveBox,
  boxDirectory,
  claimBoxDirectory,
  clearStaleBoxDirectories,
  countArchivedBoxes,
  findBoxDirectory,
  listBoxAddresses,
  newBox,
  readBox,
  withCredentialState,
  withLanded,
  writeBox,
} from './state.ts';

const REPO_ID = '849f0e6f-9fdb-4111-8132-774aa8343b7e';
const BASE = 'c43a82dab91d9702f5ef3f97548277c6a26deb40';

describe('readBox', () => {
  it('round-trips the workspace path and landed commit, and requires the workspace path', () => {
    withHome((home) => {
      const box = storeBox(home, { ...incompleteBox(), workspacePath: '/src/app', landed: BASE });
      expect(readBox(home, box.workspaceId, box.name)).toEqual(box);

      const { workspacePath: _, ...missing } = box;
      for (const [name, value] of [
        ['relative', { ...box, workspacePath: 'src/app' }],
        ['missing', missing],
      ] as const) {
        const id = randomUUID();
        const directory = writeRawBox(home, { workspaceId: box.workspaceId, name, id }, '{}');
        const transcripts = join(realpathSync(directory), 'transcripts');
        writeFileSync(
          join(directory, 'box.json'),
          JSON.stringify({ ...value, name, id, transcripts }),
        );
        expect(() => readBox(home, box.workspaceId, name)).toThrow(
          'Invalid workspace path on disk.',
        );
      }
    });
  });

  it('keeps the transcript directory through updates and rejects any other path', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      const directory = boxDirectory(home, box);
      expect(box.transcripts).toBe(join(realpathSync(directory), 'transcripts'));
      const credentials = { bindings: box.bindings, auth: box.auth, revoking: undefined };
      writeBox(home, withLanded(withCredentialState(box, credentials), BASE));
      expect(readBox(home, box.workspaceId, box.name)?.transcripts).toBe(box.transcripts);

      const elsewhere = mkdtempSync(join(tmpdir(), 'abx-elsewhere-'));
      try {
        expect(() => writeBox(home, { ...box, transcripts: elsewhere })).toThrow(
          'Invalid transcript directory',
        );
        for (const transcripts of [
          'relative/transcripts',
          '/a/../transcripts',
          7,
          undefined,
          realpathSync(elsewhere),
        ]) {
          writeFileSync(join(directory, 'box.json'), JSON.stringify({ ...box, transcripts }));
          expect(() => readBox(home, box.workspaceId, box.name)).toThrow(
            'Invalid transcript directory',
          );
        }
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });
  });

  it('round-trips account connectors and rejects agents the box lacks or that have none', () => {
    withHome((home) => {
      const box = storeBox(home, {
        ...incompleteBox(),
        agents: ['claude'],
        connectors: ['claude'],
      });
      expect(readBox(home, box.workspaceId, box.name)?.connectors).toEqual(['claude']);

      for (const connectors of [['codex'], ['claude', 'claude'], 'claude']) {
        writeFileSync(
          join(boxDirectory(home, box), 'box.json'),
          JSON.stringify({ ...box, connectors }),
        );
        expect(() => readBox(home, box.workspaceId, box.name)).toThrow(
          /Invalid (account connectors|string list) on disk/u,
        );
      }
    });
  });

  it('rejects a record written with state version 1', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      expect(box.version).toBe(2);
      writeFileSync(
        join(boxDirectory(home, box), 'box.json'),
        JSON.stringify({ ...box, version: 1 }),
      );
      expect(() => readBox(home, box.workspaceId, box.name)).toThrow('Invalid box state version');
    });
  });

  it('rejects a symlinked box.json and a record that names another box', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      const file = join(boxDirectory(home, box), 'box.json');
      const copy = join(home, 'copy.json');
      renameSync(file, copy);
      symlinkSync(copy, file);
      expect(() => readBox(home, box.workspaceId, box.name)).toThrow(
        'Could not safely read a private file.',
      );

      rmSync(file);
      writeFileSync(file, JSON.stringify({ ...box, id: randomUUID() }), { mode: 0o600 });
      expect(() => readBox(home, box.workspaceId, box.name)).toThrow(
        'Box identity does not match the state path.',
      );
    });
  });

  it('treats legacy conversation IDs as pending until the guest confirms them', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      const session = {
        name: 'claude',
        program: 'claude',
        term: 'xterm-256color',
        conversation: box.id,
      };
      writeFileSync(
        join(boxDirectory(home, box), 'box.json'),
        JSON.stringify({ ...box, sessions: [session] }),
      );

      const saved = readBox(home, box.workspaceId, box.name);
      expect(saved?.sessions).toEqual([{ ...session, conversationState: 'pending' }]);
    });
  });

  it('accepts a base commit or none, and lists only the boxes of registered workspaces', () => {
    withHome((home) => {
      const git = storeBox(home, {
        ...incompleteBox(),
        workspaceId: registerWorkspace(home, join(home, 'one'), 'git'),
      });
      const scratch = storeBox(home, {
        ...incompleteBox(),
        workspaceId: registerWorkspace(home, join(home, 'two')),
        base: null,
      });
      for (const box of [git, scratch]) {
        expect(readBox(home, box.workspaceId, box.name)).toEqual(box);

        const invalid = { ...box, base: 'main' };
        expect(() => writeBox(home, invalid)).toThrow('Invalid base commit');
        writeFileSync(join(boxDirectory(home, box), 'box.json'), JSON.stringify(invalid));
        expect(() => readBox(home, box.workspaceId, box.name)).toThrow('Invalid base commit');
      }

      const unregistered = incompleteBox();
      expect(readBox(home, unregistered.workspaceId, unregistered.name)).toBeUndefined();
      expect(() => writeBox(home, { ...unregistered, transcripts: '/x/transcripts' })).toThrow(
        'not registered',
      );

      const addresses = listBoxAddresses(home);
      expect(addresses).toHaveLength(2);
      expect(addresses).toContainEqual({ workspaceId: git.workspaceId, name: git.name });
      expect(addresses).toContainEqual({ workspaceId: scratch.workspaceId, name: scratch.name });
    });
  });
});

describe('box directories', () => {
  it('matches a name exactly, not by prefix, and stores boxes below the workspace', () => {
    withHome((home) => {
      const fix = storeBox(home, { ...incompleteBox(), name: 'fix' });
      const fixAuth = storeBox(home, { ...incompleteBox(), name: 'fix-auth' });
      const workspace = ensureTestWorkspace(home, REPO_ID);
      expect(boxDirectory(home, fix)).toBe(join(workspace, 'boxes', `fix-${fix.id.slice(0, 8)}`));
      expect(readBox(home, REPO_ID, 'fix')).toEqual(fix);
      expect(readBox(home, REPO_ID, 'fix-auth')).toEqual(fixAuth);
      expect(findBoxDirectory(home, REPO_ID, 'fix-auth')).toBe(boxDirectory(home, fixAuth));
      expect(readBox(home, REPO_ID, 'auth')).toBeUndefined();
      expect(listBoxAddresses(home, REPO_ID).map(({ name }) => name)).toEqual(['fix', 'fix-auth']);
    });
  });

  it('refuses two live directories for one name and preserves both', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      const other = writeRawBox(home, { workspaceId: REPO_ID, name: box.name }, '{}');
      expect(() => readBox(home, REPO_ID, box.name)).toThrow('More than one directory holds box');
      expect(existsSync(boxDirectory(home, box))).toBe(true);
      expect(existsSync(other)).toBe(true);
      expect(listBoxAddresses(home, REPO_ID)).toEqual([{ workspaceId: REPO_ID, name: box.name }]);
    });
  });

  it('ignores a directory without box.json and clears it before creation', () => {
    withHome((home) => {
      const workspace = ensureTestWorkspace(home, REPO_ID);
      const empty = join(workspace, 'boxes', 'task-0000aaaa');
      const used = join(workspace, 'boxes', 'task-0000bbbb');
      const other = join(workspace, 'boxes', 'other-0000cccc');
      for (const directory of [empty, used, other]) {
        mkdirSync(join(directory, 'transcripts'), { recursive: true });
      }

      writeFileSync(join(used, 'transcripts', 'session.jsonl'), '{}\n');

      expect(readBox(home, REPO_ID, 'task')).toBeUndefined();
      expect(listBoxAddresses(home, REPO_ID)).toEqual([]);

      clearStaleBoxDirectories(home, REPO_ID, 'task');
      expect(existsSync(empty)).toBe(false);
      expect(existsSync(used)).toBe(false);
      expect(
        existsSync(join(workspace, 'archive', 'task-0000bbbb', 'transcripts', 'session.jsonl')),
      ).toBe(true);
      expect(existsSync(other)).toBe(true);
      expect(countArchivedBoxes(home, REPO_ID)).toBe(0);
    });
  });

  it('archives a box in one rename and extends the name on a collision', () => {
    withHome((home) => {
      const box = storeBox(home, incompleteBox());
      const workspace = ensureTestWorkspace(home, REPO_ID);
      const taken = join(workspace, 'archive', `${box.name}-${box.id.slice(0, 8)}`);
      mkdirSync(taken, { recursive: true, mode: 0o700 });

      const archived = archiveBox(home, box);
      expect(archived).toBe(join(workspace, 'archive', `${box.name}-${hexPrefix(box.id, 12)}`));
      expect(existsSync(join(archived, 'box.json'))).toBe(true);
      expect(statSync(join(archived, 'transcripts')).isDirectory()).toBe(true);
      expect(readdirSync(taken)).toEqual([]);
      expect(readBox(home, REPO_ID, box.name)).toBeUndefined();
      expect(countArchivedBoxes(home, REPO_ID)).toBe(1);
      expect(countArchivedBoxes(home, randomUUID())).toBe(0);
      expect(() => writeBox(home, box)).toThrow('is missing');
    });
  });

  it('gives a new box another id when its directory name is in the archive', () => {
    withHome((home) => {
      const planned = incompleteBox();
      const workspace = ensureTestWorkspace(home, REPO_ID);
      mkdirSync(join(workspace, 'archive', `${planned.name}-${planned.id.slice(0, 8)}`), {
        recursive: true,
      });
      const claimed = claimBoxDirectory(home, planned);
      expect(claimed.id).not.toBe(planned.id);
      expect(
        existsSync(join(workspace, 'boxes', `${planned.name}-${claimed.id.slice(0, 8)}`)),
      ).toBe(true);
    });
  });
});

describe('reconcileBox', () => {
  it('recovers when the ready label was written before the readiness file', () => {
    const box = incompleteBox();
    const status = statusFor(box);
    status.labels['agent-box.ready'] = 'true';
    expect(reconcileBox(box, status).ready).toBe(true);
    expect(box.ready).toBe(false);
  });

  it('preserves on loss of the ready label or identity disagreement', () => {
    const box = { ...incompleteBox(), ready: true };
    const status = statusFor(box);
    status.labels['agent-box.ready'] = 'false';
    expect(() => reconcileBox(box, status)).toThrow('disk was preserved');

    const mismatch = statusFor(box);
    mismatch.labels['agent-box.id'] = REPO_ID;
    expect(() => reconcileBox(box, mismatch)).toThrow('disk was preserved');
  });

  it('requires the scratch base marker in the machine labels', () => {
    const git = incompleteBox();
    const box = { ...git, workspaceId: '3f2b8c1d-5e6a-4b7c-9d8e-0f1a2b3c4d5e', base: null };
    const status = statusFor(box);
    expect(status.labels['agent-box.base']).toBe('scratch');
    expect(statusFor(git).labels['agent-box.base']).toBe(BASE);
    expect(reconcileBox(box, status)).toEqual(box);

    status.labels['agent-box.base'] = BASE;
    expect(() => reconcileBox(box, status)).toThrow('disk was preserved');
  });

  it('binds a global profile to its login method on the physical machine', () => {
    const box: Box = {
      ...incompleteBox(),
      agents: ['codex'],
      loginProfile: 'personal',
      auth: [{ agent: 'codex', provider: 'openai', mode: 'device', from: 'native://global' }],
    };
    const machine = statusFor(box);
    expect(machine.labels['agent-box.profile-route']).toBe('codex/openai/device');
    expect(() => reconcileBox({ ...box, auth: [] }, machine)).toThrow('disk was preserved');
    delete machine.labels['agent-box.profile-route'];
    expect(() => reconcileBox(box, machine)).toThrow('disk was preserved');
  });
});

const withHome = (action: (home: string) => void): void => {
  const home = mkdtempSync(join(tmpdir(), 'abx-box-state-'));
  try {
    action(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const incompleteBox = (): Box => ({
  ...newBox({
    workspaceId: REPO_ID,
    name: 'task',
    workspacePath: '/src/app',
    base: BASE,
    template: 'template-abc123',
    network: networkPolicy('off', []),
    agents: [],
    bindings: [],
  }),
  transcripts: '/abx-test/task/transcripts',
});

const statusFor = (box: Box): FakeStatus => ({
  name: machineName(box),
  state: 'created',
  reportedState: 'created',
  labels: boxLabels(box),
  network: false,
  credentials: [],
  hosts: [],
  mounts: 0,
  sharedFolders: [],
  ports: 0,
  additionalEgress: false,
  hostAttachments: false,
});
