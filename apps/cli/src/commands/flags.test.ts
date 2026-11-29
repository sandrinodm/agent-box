import { describe, expect, it } from 'vite-plus/test';

import { flag, parseArgs } from './flags.ts';
import { closestMatch } from './suggest.ts';
import { UsageError } from './usage-error.ts';

const SPEC = {
  command: 'demo',
  flags: [
    flag('--net', 'Network.', { choices: ['off', 'restricted'] }),
    flag('--allow', 'Host.', { value: 'HOST', repeatable: true }),
    flag('--session', 'Session.', { short: '-s', value: 'NAME' }),
    flag('--force', 'Force.'),
  ],
  rest: true,
};

describe('parseArgs', () => {
  it('accepts both value spellings and short names', () => {
    const args = parseArgs(['--net', 'off', '--allow=a', '--allow', 'b', '-s=x', 'box'], SPEC);
    expect(args.value('--net')).toBe('off');
    expect(args.values('--allow')).toEqual(['a', 'b']);
    expect(args.value('--session')).toBe('x');
    expect(args.positionals).toEqual(['box']);
    expect(args.rest).toBeUndefined();
  });

  it('keeps everything after -- verbatim', () => {
    const args = parseArgs(['--force', '--', '--net', '-s'], SPEC);
    expect(args.has('--force')).toBe(true);
    expect(args.rest).toEqual(['--net', '-s']);
  });

  it('allows a value that starts with - only after =', () => {
    expect(() => parseArgs(['--session', '-x'], SPEC)).toThrow('Use --session=VALUE');
    expect(parseArgs(['--session=-x'], SPEC).value('--session')).toBe('-x');
    expect(() => parseArgs(['--session'], SPEC)).toThrow('--session requires a value.');
    expect(() => parseArgs(['--session='], SPEC)).toThrow('--session requires a value.');
  });

  it('rejects repeated single-valued options, values on switches and bad choices', () => {
    expect(() => parseArgs(['--net', 'off', '--net=off'], SPEC)).toThrow(
      '--net can be given only once.',
    );
    expect(() => parseArgs(['--force', '--force'], SPEC)).toThrow(UsageError);
    expect(() => parseArgs(['--force=yes'], SPEC)).toThrow('--force does not take a value.');
    expect(() => parseArgs(['--net', 'open'], SPEC)).toThrow(
      '--net must be one of off, restricted, not "open".',
    );
  });

  it('names the command and suggests a close option for an unknown one', () => {
    expect(() => parseArgs(['--forse'], SPEC)).toThrow(
      'Unknown option "--forse" for abx demo. Did you mean --force? See abx help demo.',
    );
    expect(() => parseArgs(['--zzz'], SPEC)).toThrow('Unknown option "--zzz" for abx demo. See');
  });

  it('rejects -- on a command that passes nothing to the guest', () => {
    expect(() => parseArgs(['--', 'x'], { ...SPEC, rest: false })).toThrow(
      'abx demo does not accept arguments after --.',
    );
  });
});

describe('closestMatch', () => {
  it('matches case-only differences and small typos, but not unrelated short words', () => {
    expect(closestMatch('Claude', ['claude', 'codex'])).toBe('claude');
    expect(closestMatch('lst', ['ls', 'list'])).toBe('ls');
    expect(closestMatch('xy', ['ls', 'rm'])).toBeUndefined();
  });
});
