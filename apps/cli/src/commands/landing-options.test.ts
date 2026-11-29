import { describe, expect, it } from 'vite-plus/test';

import { flag, parseArgs } from './flags.ts';
import { LANDING_OPTIONS, parseLandingMode } from './landing-options.ts';
import { UsageError } from './usage-error.ts';

const parse = (argv: Array<string>) =>
  parseArgs(argv, { command: 'land', flags: [...LANDING_OPTIONS, flag('--other', 'Other.')] });

describe('parseLandingMode', () => {
  it('defaults to fast-forward', () => {
    expect(parseLandingMode(parse([]))).toBe('fast-forward');
    expect(parseLandingMode(parse(['--other']))).toBe('fast-forward');
  });

  it('selects the mode named by the flag', () => {
    expect(parseLandingMode(parse(['--merge']))).toBe('merge');
    expect(parseLandingMode(parse(['--squash']))).toBe('squash');
  });

  it('rejects both flags together, in either order', () => {
    for (const argv of [
      ['--merge', '--squash'],
      ['--squash', '--merge'],
    ]) {
      expect(() => parseLandingMode(parse(argv))).toThrow(
        'Choose at most one of --merge and --squash.',
      );
      expect(() => parseLandingMode(parse(argv))).toThrow(UsageError);
    }
  });

  it('documents exactly the two mode flags', () => {
    expect(LANDING_OPTIONS.map((option) => option.name)).toEqual(['--merge', '--squash']);
  });
});
