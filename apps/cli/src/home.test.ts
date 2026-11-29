import { linuxMountType } from '@agent-box/host-platform';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { LegacyNotice } from './home.ts';

import { checkHome, getStateHome, lockPath, openHome } from './home.ts';

const PRIVATE = 0o700;
const MODE_BITS = 0o777;

let user: string;
let notices: Array<string>;
let originalHome: string | undefined;

const notice = (): LegacyNotice => ({
  userHome: user,
  report: (message) => {
    notices.push(message);
  },
});

const useHome = (path: string | undefined): void => {
  if (path === undefined) {
    delete process.env.ABX_HOME;
  } else {
    process.env.ABX_HOME = path;
  }
};

beforeEach(() => {
  user = mkdtempSync(join(tmpdir(), 'abx-home-test-'));
  notices = [];
  originalHome = process.env.ABX_HOME;
});

afterEach(() => {
  useHome(originalHome);
  rmSync(user, { recursive: true, force: true });
});

describe('openHome', () => {
  it('refuses a remote Linux home without writing its marker or consulting the engine', () => {
    const parent = realpathSync(user);
    const home = join(parent, 'missing');
    useHome(home);
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const mount = vi.mocked(linuxMountType).mockReturnValue('nfs4');
    try {
      expect(() => openHome(notice())).toThrow('Found nfs4 at ' + parent);
      expect(() => checkHome()).toThrow('Found nfs4 at ' + parent);
      expect(existsSync(home)).toBe(false);
    } finally {
      mount.mockReturnValue('ext4');
      platform.mockRestore();
    }
  });

  it('creates a private home with a layout 2 marker', () => {
    const home = join(user, 'data', 'abx');
    useHome(home);
    expect(openHome(notice())).toBe(home);
    expect(statSync(home).mode & MODE_BITS).toBe(PRIVATE);
    expect(readFileSync(join(home, 'layout.json'), 'utf8')).toBe('{"layout":2}\n');
    expect(statSync(join(home, 'layout.json')).mode & MODE_BITS).toBe(0o600);
    expect(openHome(notice())).toBe(home);
    expect(notices).toEqual([]);
  });

  it('refuses an unknown layout and a non-empty home without a layout marker', () => {
    const home = join(user, 'abx');
    useHome(home);
    mkdirSync(home, { mode: PRIVATE });
    writeFileSync(join(home, 'layout.json'), JSON.stringify({ layout: 3 }), { mode: 0o600 });
    const refusal = `${home} is not an abx layout 2 home. Point ABX_HOME elsewhere or remove it.`;
    expect(() => openHome(notice())).toThrow(refusal);
    expect(() => checkHome()).toThrow(refusal);

    rmSync(join(home, 'layout.json'));
    mkdirSync(join(home, 'leftover'));
    expect(() => openHome(notice())).toThrow(refusal);
    expect(() => checkHome()).toThrow(refusal);
    expect(readdirSync(home)).toEqual(['leftover']);
  });

  it('retries an interrupted first layout rename and preserves unrecognized entries', () => {
    const home = join(user, 'state');
    useHome(home);
    mkdirSync(home, { mode: PRIVATE });
    const stage = join(home, 'layout.json.12345678-1234-1234-1234-123456789abc.tmp');
    writeFileSync(stage, 'foreign', { mode: 0o600 });
    expect(() => openHome(notice())).toThrow('not an abx layout');
    writeFileSync(stage, '{"lay');
    expect(checkHome()).toBe(home);
    expect(existsSync(join(home, 'layout.json'))).toBe(false);
    expect(openHome(notice())).toBe(home);
    expect(readFileSync(join(home, 'layout.json'), 'utf8')).toBe('{"layout":2}\n');
  });

  it('refuses a symlinked or shared home', () => {
    const target = join(user, 'target');
    mkdirSync(target, { mode: PRIVATE });
    const link = join(user, 'link');
    symlinkSync(target, link);
    useHome(link);
    expect(() => openHome(notice())).toThrow('must be a directory owned by you');
    expect(() => checkHome()).toThrow('must be a directory owned by you');
    expect(readdirSync(target)).toEqual([]);

    const shared = join(user, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    useHome(shared);
    expect(() => openHome(notice())).toThrow('must be a directory owned by you');
  });

  it('reports state from an older release once, only for the default home', () => {
    mkdirSync(join(user, '.agent-box'));
    useHome(undefined);
    expect(openHome(notice())).toBe(join(user, '.abx'));
    expect(openHome(notice())).toBe(join(user, '.abx'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(join(user, '.agent-box'));
    expect(notices[0]).toContain('abx-*');

    useHome(join(user, 'explicit'));
    openHome(notice());
    expect(notices).toHaveLength(1);
  });

  it('rejects a relative ABX_HOME', () => {
    useHome('relative/home');
    expect(() => openHome(notice())).toThrow('ABX_HOME must be an absolute path.');
    expect(() => checkHome()).toThrow('ABX_HOME must be an absolute path.');
    expect(() => getStateHome()).toThrow('ABX_HOME must be an absolute path.');
  });
});

describe('checkHome', () => {
  it('accepts a missing or empty home without creating anything', () => {
    const home = join(user, 'missing');
    useHome(home);
    expect(checkHome()).toBe(home);
    expect(existsSync(home)).toBe(false);

    mkdirSync(home, { mode: PRIVATE });
    expect(checkHome()).toBe(home);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe('lockPath', () => {
  it('creates private lock directories below an existing home', () => {
    const home = join(user, 'abx');
    useHome(home);
    openHome(notice());
    const path = lockPath(home, 'workspaces', 'id', 'box.lock');
    expect(path).toBe(join(home, 'locks', 'workspaces', 'id', 'box.lock'));
    expect(statSync(join(home, 'locks', 'workspaces', 'id')).mode & MODE_BITS).toBe(PRIVATE);
    expect(existsSync(path)).toBe(false);
  });

  it('never creates a missing home and refuses path traversal', () => {
    const home = join(user, 'missing');
    expect(() => lockPath(home, 'config.lock')).toThrow('must be a directory owned by you');
    expect(existsSync(home)).toBe(false);

    mkdirSync(home, { mode: PRIVATE });
    expect(() => lockPath(home, '..', 'escape.lock')).toThrow('Invalid lock path segment.');
    expect(() => lockPath(home, 'a/b.lock')).toThrow('Invalid lock path segment.');
  });
});
