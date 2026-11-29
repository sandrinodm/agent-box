import { decodeJson, isRecord } from '@agent-box/agent-api';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vite-plus/test';

import { openCliTerminal } from './cli-terminal.ts';

const BINARY = join(import.meta.dirname, '../../../build/abx');
const BADGE = '[abx]';
const END = '__ABX_OUTPUT_END__';
// Keep the PTY open until the reader has received every byte written before the marker.
const CAPTURE = ['"$@"', 'status=$?', `printf '%s' '${END}'`, 'read -r ack', 'exit "$status"'].join(
  '\n',
);

describe('terminal presentation', () => {
  it('keeps the same help hierarchy in color and monochrome', async () => {
    const color = await capture([BINARY, 'help', 'shell']);
    const plain = await capture([BINARY, 'help', 'shell'], { NO_COLOR: '1' });
    expect(color.status).toBe(0);
    expect(color.text).toContain('\u001b[');
    expect(plain.text).toBe(stripVTControlCharacters(color.text));
    expect(plain.text).toContain(BADGE);
    expect(plain.text).toContain('abx shell');
  });

  it('styles stderr independently of a redirected stdout', async () => {
    const result = await capture(
      ['/bin/sh', '-c', 'exec "$1" unknown-command >/dev/null', 'abx-test', BINARY],
      { NO_COLOR: '1' },
    );
    expect(result.status).toBe(2);
    expect(result.text).toContain('[abx]  Error');
    expect(result.text).toContain('Unknown command');
  });

  it('emits a clean agent reference even on a color terminal', async () => {
    const result = await capture([BINARY, '--agent-mode']);
    expect(result.status).toBe(0);
    const reference = decodeJson(result.text);
    expect(isRecord(reference) ? reference.name : undefined).toBe('abx');
    expect(result.text).not.toContain('\u001b');
  });
});

async function capture(args: Array<string>, env: Record<string, string> = {}) {
  const session = openCliTerminal(['/bin/sh', '-c', CAPTURE, 'abx-test', ...args], tmpdir(), {
    TERM: 'xterm-256color',
    ABX_HOME: 'relative',
    ABX_SMOLVM_STATE_DIR: join(tmpdir(), 'abx-presentation-engine'),
    ...env,
  });
  try {
    await session.waitFor(END);
    const output = session.output();
    const text = output.slice(0, output.indexOf(END));
    session.terminal.write('\n');
    const status = await session.process.exited;
    return { status, text };
  } finally {
    session.close();
  }
}
