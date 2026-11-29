import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import * as tty from './tty.ts';

const NATIVE_SOURCE = join(import.meta.dirname, '..', '..', '..', 'native', 'wizard.c');
const FIRST_ENUM = /enum \{([^}]*)\}/u;
const KEY_ENTRY = /^(KEY_[A-Z_]+)(?: = (\d+))?$/u;

/**
 * Reads the key codes of the first enum in wizard.c, applying C's implicit increment.
 */
const nativeKeyCodes = () => {
  const body = FIRST_ENUM.exec(readFileSync(NATIVE_SOURCE, 'utf8'))?.[1] ?? '';
  const entries: Array<[string, number]> = [];
  let next = 0;
  for (const entry of body.split(',').map((part) => part.trim())) {
    const match = KEY_ENTRY.exec(entry);
    if (!match?.[1]) {
      // The key codes come first. Later entries are unrelated constants with explicit values.
      break;
    }

    next = match[2] === undefined ? next : Number(match[2]);
    entries.push([match[1], next]);
    next += 1;
  }

  return Object.fromEntries(entries);
};

describe('wizard key codes', () => {
  it('match the codes the native terminal reader returns', () => {
    const exported = Object.fromEntries(
      Object.entries(tty).filter(([name]) => name.startsWith('KEY_')),
    );
    expect(Object.keys(exported).length).toBeGreaterThan(0);
    expect(exported).toEqual(nativeKeyCodes());
  });
});
