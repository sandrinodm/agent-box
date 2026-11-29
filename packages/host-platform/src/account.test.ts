import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { currentAccount } from './account.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'abx-account-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Answers a passwd lookup for uid 1500 with the given home.
 */
const passwd = (home: string) => (uid: number) =>
  uid === 1500 ? `dev:x:1500:1500::${home}:/bin/sh\n` : '';

describe('currentAccount on Linux', () => {
  it('uses the real path of a linked home', () => {
    const real = join(root, 'data', 'dev');
    const linked = join(root, 'home');
    mkdirSync(real, { recursive: true });
    symlinkSync(join(root, 'data'), linked);
    expect(currentAccount('linux', 1500, passwd(join(linked, 'dev'))).homedir).toBe(real);
  });

  it('keeps a home that does not exist as recorded', () => {
    const missing = join(root, 'missing', 'dev');
    expect(currentAccount('linux', 1500, passwd(missing)).homedir).toBe(missing);
  });
});
