import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { Host } from '../boxes/host.ts';

import { makeBackend } from '../boxes/stop.fixture.ts';
import { withSelectedBox } from './box-selection.ts';

describe('withSelectedBox', () => {
  it('rejects a missing box without creating state or lock files', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-selection-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'abx-selection-cwd-'));
    try {
      const acquired: Array<number> = [];
      const host: Host = {
        home,
        backend: makeBackend([], []),
        lock: {
          acquire: () => acquired.push(1),
          release: () => undefined,
        },
      };
      let ran = false;
      expect(() =>
        withSelectedBox({ openHost: () => host, scratch: true }, { name: 'nope', cwd }, () => {
          ran = true;
        }),
      ).toThrow('No managed box has that name in this scratch directory.');
      expect(ran).toBe(false);
      expect(acquired).toEqual([]);
      expect(existsSync(join(home, 'workspaces'))).toBe(false);
      expect(existsSync(join(home, 'locks'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
