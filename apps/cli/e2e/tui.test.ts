import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vite-plus/test';

import { openCliTerminal } from './cli-terminal.ts';

const BINARY = join(import.meta.dirname, '../../../build/abx');
const INVALID_ENV = {
  ABX_HOME: 'relative',
  ABX_SMOLVM: '/nonexistent/abx-test-smolvm',
  ABX_SMOLVM_STATE_DIR: join(tmpdir(), 'abx-tui-engine'),
};
const ENTER_ALT_BUFFER = '\u001b[?1049h';
const EXIT_ALT_BUFFER = '\u001b[?1049l';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const FRAME_START = '\u001b[H';
const FRAME_END = '\u001b[J';
const TERMINAL_RESTORED = 'TUI terminal modes restored';
const TUI_SHELL_FIXTURE = join(import.meta.dirname, 'tui-shell.sh');

type TerminalSession = ReturnType<typeof openCliTerminal>;

describe('compiled tui', () => {
  it('refuses piped abx tui with needs-terminal', () => {
    const result = spawnSync(BINARY, ['tui'], {
      cwd: tmpdir(),
      env: INVALID_ENV,
      timeout: 2000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('needs an interactive terminal');
  });

  it('launches on bare abx in a PTY, switches sections 1-5, and restores terminal modes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'abx-tui-e2e-'));
    const home = join(root, 'home');
    const workspace = mkdtempSync(join(root, 'work-'));
    const env = {
      ABX_HOME: home,
      ABX_SMOLVM: '/nonexistent/abx-test-smolvm',
      ABX_SMOLVM_STATE_DIR: join(root, 'engine'),
    };
    const session = openCliTerminal(['/bin/sh', TUI_SHELL_FIXTURE, BINARY], workspace, env);
    try {
      const initial = await readFrame(session, '[1 Repo]');
      expect(initial).toContain('[abx]');
      expect(initial).toContain('2 All(0)');
      expect(initial).toContain('3 Sessions');
      expect(initial).toContain('4 Auth');
      expect(initial).toContain('5 System');

      const authFrame = await press(session, '4', '[4 Auth]');
      expect(authFrame).toContain('Claude Code');

      const systemFrame = await press(session, '5', '[5 System]');
      expect(systemFrame).toContain('Base Image');

      const hostFrame = await press(session, '\t\t', 'Host readiness');
      expect(hostFrame).toContain('Platform');

      session.terminal.write('q');
      await session.waitFor(TERMINAL_RESTORED);
      expect(await session.process.exited).toBe(0);
      const output = session.output();
      expect(output).toContain(ENTER_ALT_BUFFER + HIDE_CURSOR);
      expect(output).toContain(EXIT_ALT_BUFFER + SHOW_CURSOR);
    } finally {
      session.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens in global All Boxes mode when launched outside a valid workspace', async () => {
    const session = openCliTerminal(['/bin/sh', TUI_SHELL_FIXTURE, BINARY], tmpdir(), INVALID_ENV);
    try {
      const initial = await readFrame(session, '[2 All(0)]');
      expect(initial).toContain('Global mode');
      expect(initial).toContain('image: not built');

      const afterError = await press(session, 'X', 'ABX_HOME must be an absolute path.');
      expect(afterError).toContain('[2 All(0)]');

      session.terminal.write('q');
      await session.waitFor(TERMINAL_RESTORED);
      expect(await session.process.exited).toBe(0);
    } finally {
      session.close();
    }
  });
});

async function press(session: TerminalSession, keys: string, marker: string): Promise<string> {
  const from = session.output().length;
  session.terminal.write(keys);
  return readFrame(session, marker, from);
}

async function readFrame(session: TerminalSession, marker: string, from = 0): Promise<string> {
  await session.waitFor(marker, from);
  const markerStart = session.output().indexOf(marker, from);
  const markerEnd = markerStart + marker.length;
  await session.waitFor(FRAME_END, markerEnd);

  const output = session.output();
  const frameStart = output.lastIndexOf(FRAME_START, markerStart);
  const frameEnd = output.indexOf(FRAME_END, markerEnd);
  return stripVTControlCharacters(output.slice(frameStart, frameEnd));
}
