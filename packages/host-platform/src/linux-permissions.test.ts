import { afterEach, describe, expect, it } from 'vite-plus/test';

import { restrictOtherWriters } from './linux-permissions.ts';

/**
 * Restores `mask` and returns the umask that was in effect.
 */
const swapUmask = (mask: number): number => process.umask(mask);

describe('restrictOtherWriters', () => {
  const original = swapUmask(0o022);
  swapUmask(original);
  afterEach(() => {
    swapUmask(original);
  });

  it.each([
    [0o002, 0o022],
    [0o000, 0o022],
    [0o077, 0o077],
    [0o027, 0o027],
  ])('turns umask %o into %o without loosening it', (start, expected) => {
    swapUmask(start);
    restrictOtherWriters();
    expect(swapUmask(original)).toBe(expected);
  });
});
