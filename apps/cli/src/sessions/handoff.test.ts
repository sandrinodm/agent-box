import type { Invocation } from '@agent-box/smolvm';

import { describe, expect, it } from 'vite-plus/test';

import { classify } from '../output/errors.ts';
import { handoff, runAndWait, spawnAndWait } from './handoff.ts';

const invocation = (overrides: Partial<Invocation> = {}): Invocation => ({
  binary: '/fixture/bin/smolvm',
  args: ['machine', 'exec', '--name', 'abx-1'],
  env: { HOME: '/home/user', LANG: 'C.UTF-8' },
  ...overrides,
});

const refuseReplacement = (): number => {
  throw new Error('The process must not be replaced.');
};

describe('handoff', () => {
  it('passes the binary and arguments, then the environment, as NUL-terminated blocks', () => {
    const received: Array<string> = [];
    handoff(invocation(), (argv, env) => {
      received.push(argv, env);
      return 0;
    });
    expect(received).toEqual([
      '/fixture/bin/smolvm\0machine\0exec\0--name\0abx-1\0',
      'HOME=/home/user\0LANG=C.UTF-8\0',
    ]);
  });

  it('returns the status of the replacement process', () => {
    expect(handoff(invocation(), () => 7)).toBe(7);
    expect(handoff(invocation(), () => 0)).toBe(0);
  });

  it('sends an empty block for an empty environment', () => {
    let env = 'unset';
    handoff(invocation({ env: {} }), (_argv, block) => {
      env = block;
      return 0;
    });
    expect(env).toBe('');
  });

  it('keeps an empty argument and a value with spaces intact', () => {
    let argv = '';
    handoff(invocation({ args: ['', 'two words'] }), (block) => {
      argv = block;
      return 0;
    });
    expect(argv).toBe('/fixture/bin/smolvm\0\0two words\0');
  });

  it('refuses a NUL byte in the binary, an argument or the environment', () => {
    const message = 'An executable argument or environment value contains a NUL byte.';
    expect(() => handoff(invocation({ args: ['a\0b'] }), refuseReplacement)).toThrow(message);
    expect(() => handoff(invocation({ binary: 'smol\0vm' }), refuseReplacement)).toThrow(message);
    expect(() => handoff(invocation({ env: { KEY: 'va\0lue' } }), refuseReplacement)).toThrow(
      message,
    );
  });
});

const shell = (script: string, env: Record<string, string> = {}): Invocation =>
  invocation({ binary: '/bin/sh', args: ['-c', script], env });

describe('runAndWait', () => {
  it('returns the exit status of the child, including a guest exit 2', () => {
    expect(runAndWait(shell('exit 0'))).toBe(0);
    expect(runAndWait(shell('exit 2'))).toBe(2);
  });

  it('returns 128 plus the signal number for a child killed by a signal', () => {
    expect(runAndWait(shell('kill -TERM $$'))).toBe(143);
  });

  it('passes the invocation environment and nothing else', () => {
    expect(runAndWait(shell('test "$X" = y && test -z "$HOME"', { X: 'y' }))).toBe(0);
  });

  it('reports a child that cannot start as backend-failed', () => {
    const missing = invocation({ binary: '/nonexistent/smolvm', env: {} });
    expect(() => runAndWait(missing)).toThrow('Could not run /nonexistent/smolvm.');
    let code = 'none';
    try {
      runAndWait(missing);
    } catch (error) {
      code = classify(error).code;
    }

    expect(code).toBe('backend-failed');
  });
});

describe('spawnAndWait', () => {
  it('passes the invocation to the native bridge as NUL-terminated blocks and returns its status', () => {
    const received: Array<string> = [];
    const status = spawnAndWait(invocation(), (argv, env) => {
      received.push(argv, env);
      return 2;
    });
    expect(status).toBe(2);
    expect(received).toEqual([
      '/fixture/bin/smolvm\0machine\0exec\0--name\0abx-1\0',
      'HOME=/home/user\0LANG=C.UTF-8\0',
    ]);
  });

  it('reports a negative errno from the bridge as backend-failed', () => {
    let code = 'none';
    try {
      spawnAndWait(invocation(), () => -2);
    } catch (error) {
      code = classify(error).code;
    }

    expect(code).toBe('backend-failed');
  });
});
