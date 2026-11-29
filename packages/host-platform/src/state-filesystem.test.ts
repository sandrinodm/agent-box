import type * as Fs from 'node:fs';

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { checkOpenStateFile, checkStateFile, checkStateFilesystem } from './state-filesystem.ts';

vi.unmock('./linux-mount.ts');
vi.mock('node:fs', { spy: true });
const nativeFs = await vi.importActual<typeof Fs>('node:fs');

/**
 * A longer mount ID shares the descriptor ID's prefix and belongs to a different mount.
 */
function mockProcMount(type: string): void {
  vi.mocked(readFileSync)
    .mockReturnValueOnce('pos:\t0\nflags:\t0400000\nmnt_id:\t42\n')
    .mockReturnValueOnce(
      '420 1 8:1 / / rw - ext4 /dev/vda rw\n' +
        `42 420 0:32 /subvolume /state rw shared:3 - ${type} /dev/loop0 rw\n`,
    );
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-filesystem-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('Linux state directories', () => {
  it.each([
    'btrfs',
    'xfs',
    'nfs',
    'nfs4',
    'cifs',
    'smb3',
    'fuse',
    'fuse.sshfs',
    'fuseblk',
    'tmpfs',
    'overlay',
    'ext3',
    'zfs',
    'unknown',
  ])('refuses %s at the nearest existing parent before creating anything', (type) => {
    const path = join(root, 'missing', 'state');
    mockProcMount(type);
    expect(() => checkStateFilesystem(path, 'linux', true)).toThrow(
      'State at ' + path + ' requires local ext4. Found ' + type + ' at ' + root,
    );
    expect(readFileSync).toHaveBeenCalledWith('/proc/self/mountinfo', 'utf8');
    expect(openSync).toHaveBeenCalledWith(root, expect.any(Number));
    expect(existsSync(join(root, 'missing'))).toBe(false);
  });

  it('accepts local ext4 identified by the open directory mount ID', () => {
    mockProcMount('ext4');
    expect(checkStateFilesystem(root, 'linux')).toBe(true);
  });

  it.each([0o775, 0o757])('refuses directory mode %i at the leaf and its ancestors', (mode) => {
    const state = join(root, 'state');
    mkdirSync(state, { mode: 0o700 });
    chmodSync(state, mode);
    for (const path of [state, join(state, 'child')]) {
      expect(() => checkStateFilesystem(path, 'linux', true, () => 'ext4')).toThrow(
        state + ' must be a directory owned by you or root',
      );
    }

    expect(existsSync(join(state, 'child'))).toBe(false);
  });

  it('allows a root-owned sticky ancestor only when its child is protected', () => {
    const shared = join(root, 'shared');
    const state = join(shared, 'state');
    mkdirSync(shared);
    mkdirSync(state, { mode: 0o700 });
    const sticky = Object.assign(nativeFs.lstatSync(shared), {
      uid: 0,
      mode: constants.S_IFDIR | 0o1777,
    });
    const stat = vi
      .mocked(lstatSync)
      .mockImplementation((path, options) =>
        path === shared ? sticky : nativeFs.lstatSync(path, options),
      );
    try {
      expect(checkStateFilesystem(state, 'linux', false, () => 'ext4')).toBe(true);
      expect(() => checkStateFilesystem(shared, 'linux', false, () => 'ext4')).toThrow(
        shared + ' must be a directory',
      );
      chmodSync(state, 0o775);
      expect(() => checkStateFilesystem(state, 'linux', false, () => 'ext4')).toThrow(
        state + ' must be a directory',
      );
    } finally {
      stat.mockRestore();
    }
  });

  it('reports an unknown filesystem when the descriptor mount ID has no matching row', () => {
    vi.mocked(readFileSync)
      .mockReturnValueOnce('mnt_id:\t42\n')
      .mockReturnValueOnce('420 1 8:1 / / rw - ext4 /dev/vda rw\n');
    expect(() => checkStateFilesystem(root, 'linux')).toThrow('Found unknown at ' + root);
  });

  it('confirms the mount of the newly created directory and checks it again on reopen', () => {
    const path = join(root, 'state');
    const probe = vi.fn<(directory: string) => string>(() => 'ext4');
    checkStateFilesystem(path, 'linux', false, probe);
    expect(existsSync(path)).toBe(false);
    checkStateFilesystem(path, 'linux', true, probe);
    expect(probe.mock.calls).toEqual([[root], [root], [path]]);
    expect(() => checkStateFilesystem(path, 'linux', true, () => 'nfs4')).toThrow('Found nfs4');
  });

  it('checks a state file on its own mount even when its directory is ext4', () => {
    const database = join(root, 'smolvm.db');
    writeFileSync(database, '');
    mockProcMount('ext4');
    mockProcMount('nfs');
    expect(() => checkStateFile(database, 'linux')).toThrow('Found nfs at ' + database);
    expect(openSync).toHaveBeenCalledWith(database, expect.any(Number));
  });

  it('checks ownership and the mount of the already opened evidence file', () => {
    const path = join(root, 'evidence.json');
    writeFileSync(path, '{}', { mode: 0o600 });
    const descriptor = openSync(path, 'r');
    try {
      const stat = fstatSync(descriptor);
      mockProcMount('ext4');
      expect(() => checkOpenStateFile(path, 'linux', descriptor)).not.toThrow();
      expect(readFileSync).toHaveBeenCalledWith('/proc/self/fdinfo/' + descriptor, 'utf8');

      const otherOwner = (process.geteuid?.() ?? 0) + 1;
      vi.mocked(fstatSync).mockReturnValueOnce(Object.assign(stat, { uid: otherOwner }));
      expect(() => checkOpenStateFile(path, 'linux', descriptor)).toThrow('owned by you or root');
    } finally {
      closeSync(descriptor);
    }
  });

  it.each([0o660, 0o602])('refuses opened state file mode %i', (mode) => {
    const path = join(root, 'state');
    writeFileSync(path, '', { mode: 0o600 });
    chmodSync(path, mode);
    const descriptor = openSync(path, 'r');
    try {
      expect(() => checkOpenStateFile(path, 'linux', descriptor)).toThrow(
        path + ' must be a file owned by you or root and safe from other writers',
      );
    } finally {
      closeSync(descriptor);
    }
  });

  it('follows an owned ancestor link, such as a linked home, after checking its target', () => {
    const target = join(root, 'target');
    const alias = join(root, 'alias');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, alias);
    expect(checkStateFilesystem(join(alias, 'state'), 'linux', true, () => 'ext4')).toBe(true);
    expect(existsSync(join(target, 'state'))).toBe(true);
  });

  it('refuses an ancestor link whose target other accounts can write', () => {
    const target = join(root, 'shared');
    const alias = join(root, 'alias');
    mkdirSync(target);
    chmodSync(target, 0o777);
    symlinkSync(target, alias);
    expect(() => checkStateFilesystem(join(alias, 'state'), 'linux', true, () => 'ext4')).toThrow(
      target + ' must be a directory owned by you or root',
    );
    expect(existsSync(join(target, 'state'))).toBe(false);
  });

  it('refuses an ancestor link whose target is not on ext4', () => {
    const target = join(root, 'target');
    const alias = join(root, 'alias');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, alias);
    expect(() =>
      checkStateFilesystem(join(alias, 'state'), 'linux', true, (directory) =>
        directory.startsWith(target) ? 'nfs' : 'ext4',
      ),
    ).toThrow('Found nfs');
    expect(existsSync(join(target, 'state'))).toBe(false);
  });

  it('refuses a dangling ancestor link and a linked state directory', () => {
    const dangling = join(root, 'dangling');
    symlinkSync(join(root, 'missing'), dangling);
    expect(() =>
      checkStateFilesystem(join(dangling, 'state'), 'linux', true, () => 'ext4'),
    ).toThrow(dangling + ' is a link whose target cannot be resolved');

    const target = join(root, 'target');
    const leaf = join(root, 'leaf');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, leaf);
    expect(() => checkStateFilesystem(leaf, 'linux', true, () => 'ext4')).toThrow(
      leaf + ' must be a directory',
    );
  });
});
