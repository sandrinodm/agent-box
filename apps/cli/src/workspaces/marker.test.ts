import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { assertLockLocation, LOCK } from '../lock.fixture.ts';
import { gitWorkspacePath, markerDirectory, readMarker, writeMarker } from './marker.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

let folder: string;
let directory: string;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'abx-marker-')));
  directory = join(folder, '.abx');
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const plant = (content: string, mode = 0o600): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, 'workspace.json'), content, { mode });
  chmodSync(join(directory, 'workspace.json'), mode);
};

const invalid = (): string => `${join(directory, 'workspace.json')} is not a valid abx workspace`;

describe('readMarker', () => {
  it('returns undefined for a folder without a marker', () => {
    expect(readMarker(directory)).toBeUndefined();
    mkdirSync(directory, { mode: 0o700 });
    expect(readMarker(directory)).toBeUndefined();
  });

  it('reads a marker shipped with a folder that other users may read', () => {
    plant(JSON.stringify({ id: ID }), 0o644);
    chmodSync(directory, 0o755);
    expect(readMarker(directory)).toBe(ID);
  });

  it('rejects content that is anything but exactly one lowercase UUID id', () => {
    const cases = [
      'not json',
      JSON.stringify([ID]),
      JSON.stringify({ id: ID, path: '/elsewhere' }),
      JSON.stringify({ id: ID.toUpperCase() }),
      JSON.stringify({ id: 'scratch-' + 'a'.repeat(64) }),
      JSON.stringify({ workspace: ID }),
      JSON.stringify({ id: ID, padding: 'x'.repeat(300) }),
    ];
    for (const content of cases) {
      plant(content);
      expect(() => readMarker(directory)).toThrow(invalid());
    }
  });

  it('rejects a symlinked marker, a group-writable marker and a symlinked marker directory', () => {
    const target = join(folder, 'target.json');
    writeFileSync(target, JSON.stringify({ id: ID }), { mode: 0o600 });
    mkdirSync(directory, { mode: 0o700 });
    symlinkSync(target, join(directory, 'workspace.json'));
    expect(() => readMarker(directory)).toThrow(invalid());

    rmSync(directory, { recursive: true });
    plant(JSON.stringify({ id: ID }), 0o620);
    expect(() => readMarker(directory)).toThrow(invalid());

    rmSync(directory, { recursive: true });
    const real = join(folder, 'real');
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, 'workspace.json'), JSON.stringify({ id: ID }), { mode: 0o600 });
    symlinkSync(real, directory, 'dir');
    expect(() => readMarker(directory)).toThrow('must be a directory owned by you');
  });

  it('rejects a marker directory that other users can write', () => {
    plant(JSON.stringify({ id: ID }));
    chmodSync(directory, 0o777);
    expect(() => readMarker(directory)).toThrow('must be a directory owned by you');
  });
});

describe('writeMarker', () => {
  it('creates a private marker directory and writes exactly the id', () => {
    const locks: Array<string> = [];
    const lock = {
      acquire: (path: string) => {
        assertLockLocation(path);
        locks.push(path);
        return 1;
      },
      release: () => undefined,
    };
    expect(writeMarker(directory, ID, lock)).toBe(ID);
    expect(readFileSync(join(directory, 'workspace.json'), 'utf8')).toBe(`{"id":"${ID}"}\n`);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, 'workspace.json')).mode & 0o777).toBe(0o600);
    expect(locks).toEqual([join(directory, 'workspace.lock')]);
  });

  it('keeps a marker another process wrote first', () => {
    const racing = {
      acquire: (path: string) => {
        plant(JSON.stringify({ id: OTHER_ID }));
        return LOCK.acquire(path);
      },
      release: LOCK.release,
    };
    expect(writeMarker(directory, ID, racing)).toBe(OTHER_ID);
    expect(readMarker(directory)).toBe(OTHER_ID);
  });

  it('never replaces a malformed marker unless asked to', () => {
    plant('{"id":');
    expect(() => writeMarker(directory, ID, LOCK)).toThrow(invalid());
    expect(readFileSync(join(directory, 'workspace.json'), 'utf8')).toBe('{"id":');
    expect(writeMarker(directory, ID, LOCK, { replace: true })).toBe(ID);
    expect(readMarker(directory)).toBe(ID);
  });
});

describe('marker locations', () => {
  it('places Git markers in the common directory and scratch markers in the folder', () => {
    const repository = join(folder, 'repo');
    mkdirSync(join(repository, '.git'), { recursive: true });
    expect(gitWorkspacePath(join(repository, '.git'))).toBe(repository);
    expect(markerDirectory('git', repository)).toBe(join(repository, '.git', 'abx'));
    expect(markerDirectory('scratch', repository)).toBe(join(repository, '.abx'));

    const modules = join(folder, 'modules', 'lib');
    mkdirSync(modules, { recursive: true });
    expect(gitWorkspacePath(modules)).toBe(modules);
    expect(markerDirectory('git', modules)).toBe(join(modules, 'abx'));
  });
});
