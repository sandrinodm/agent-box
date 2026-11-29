import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vite-plus/test';

import { openCliTerminal } from './cli-terminal.ts';

const BINARY = join(import.meta.dirname, '../../../build/abx');
const ENV = {
  ABX_HOME: 'relative',
  ABX_SMOLVM: '/nonexistent/abx-test-smolvm',
  ABX_SMOLVM_STATE_DIR: join(tmpdir(), 'abx-wizard-engine'),
};
const EXIT_ALT_BUFFER = '\u001b[?1049l';
const ENTER_ALT_BUFFER = '\u001b[?1049h';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const FRAME_START = '\u001b[H';
const FRAME_END = '\u001b[J';
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';
const CHOOSE_ACTION = 'Choose an action';
const CHOOSE_AGENT = 'Choose an agent';
const CHOOSE_IMAGE_AGENT = 'Choose an agent to build';
const BOX_NAME = 'Box name (optional)';
const PREVIEW = 'Preview command';
const KEEP = 'Print command';
const RUN = 'Run command';
const CLAUDE_CODE = 'Claude Code';
const ALL_AGENTS = 'All available agents';
const BUILD_ALL = 'abx image build';
const INVALID_BOX_NAME = 'Names must start with a lowercase letter or digit.';
const TERMINAL_RESTORED = 'Shell terminal modes restored';
const INVALID_HOST = 'ABX_HOME must be an absolute path';
const SHORT_TERMINAL = { columns: 35, rows: 7 };
const WHITESPACE = /\s+/gu;
const WIZARD_SHELL = [
  '/bin/stty -echo || exit 90',
  'saved_modes=$(/bin/stty -g) || exit 91',
  '"$@" wizard',
  'wizard_status=$?',
  'restored_modes=$(/bin/stty -g) || exit 92',
  '[ "$saved_modes" = "$restored_modes" ] || exit 93',
  `printf '%s\\n' '${TERMINAL_RESTORED}'`,
  'exit "$wizard_status"',
].join('\n');
const KEYS = {
  up: '\u001b[A',
  down: '\u001b[B',
  right: '\u001b[C',
  left: '\u001b[D',
  home: '\u001b[H',
  end: '\u001b[F',
  delete: '\u001b[3~',
  pageUp: '\u001b[5~',
  pageDown: '\u001b[6~',
  escape: '\u001b',
  enter: '\r',
  backspace: '\u007f',
  ctrlC: '\u0003',
};

type TerminalSession = ReturnType<typeof openCliTerminal>;

describe('compiled wizard', () => {
  it('gives piped callers a noninteractive alternative', () => {
    const result = spawnSync(BINARY, ['wizard'], {
      cwd: tmpdir(),
      env: ENV,
      input: '1\ny\n',
      timeout: 2000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('needs an interactive terminal');
    expect(result.stderr.toString()).toContain('abx help');
  });

  it('offers scratch tasks automatically outside Git', async () => {
    const session = openWizardInShell();
    try {
      const root = (await readFrame(session, CHOOSE_ACTION)).replaceAll(WHITESPACE, ' ');
      expect(root).toContain('empty /work that persists');
      expect(root).toContain('Host files stay on the host.');
      expect(root).not.toContain('Review work');
      expect(root).not.toContain('! No Git checkout');
      const agent = await press(session, KEYS.enter, CHOOSE_AGENT);
      expect(agent).toContain('uses /work inside the selected scratch box');
      expect(agent).not.toContain('Git branch');
      await press(session, KEYS.left, CHOOSE_ACTION);
      const list = await press(session, KEYS.down.repeat(2), '├─ List boxes');
      expect(list).toContain('See scratch boxes for this directory');
      const workspace = await press(session, KEYS.end, '├─ Workspace');
      expect(workspace).toContain('which workspace this folder belongs to');
      const views = await press(session, KEYS.enter, 'Choose a workspace view');
      expect(views).toContain('All workspaces');
      session.terminal.write('q');
      await restoredOutput(session, 0);
    } finally {
      session.close();
    }
  });

  it('warns for an unborn checkout and dispatches with explicit scratch', async () => {
    const checkout = mkdtempSync(join(tmpdir(), 'abx-wizard-checkout-'));
    try {
      const setup = spawnSync('git', ['init', '-q'], { cwd: checkout });
      expect(setup.status).toBe(0);
      const automatic = openWizardInShell(checkout);
      try {
        const root = (await readFrame(automatic, CHOOSE_ACTION)).replaceAll(WHITESPACE, ' ');
        expect(root).toContain('The current Git branch has no commits.');
        expect(root).toContain('abx --no-git wizard');
        expect(root).toContain('Review work');
        const image = await press(automatic, KEYS.end + KEYS.up, '├─ Build an image');
        expect(image).not.toContain('The current Git branch has no commits.');
        automatic.terminal.write('q');
        await restoredOutput(automatic, 0);
      } finally {
        automatic.close();
      }

      const explicit = openWizardInShell(checkout, ['--no-git']);
      try {
        const root = (await readFrame(explicit, CHOOSE_ACTION)).replaceAll(WHITESPACE, ' ');
        expect(root).toContain('empty /work that persists');
        expect(root).not.toContain('The current Git branch has no commits.');
        const preview = await press(explicit, KEYS.down.repeat(2) + KEYS.enter, PREVIEW);
        expect(preview).toContain('abx --no-git ls');
        explicit.terminal.write(KEYS.down + KEYS.enter);
        const output = await restoredOutput(explicit, 1);
        expect(output).toContain('abx --no-git ls');
        expect(output).toContain(INVALID_HOST);
      } finally {
        explicit.close();
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('validates and edits a box name, preserves the draft, and keeps the command', async () => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      await press(session, KEYS.enter, CHOOSE_AGENT);
      await press(session, KEYS.down + KEYS.right, BOX_NAME);
      await press(session, 'Q-autx' + KEYS.enter, INVALID_BOX_NAME);

      const edits = KEYS.home + KEYS.delete + 'q' + KEYS.end + KEYS.backspace + 'h';
      const command = 'abx codex q-auth';
      const preview = await press(session, edits + KEYS.enter, PREVIEW);
      expect(preview).toContain(command);

      const draft = await press(session, KEYS.escape, BOX_NAME);
      expect(draft).toContain('q-auth');
      await press(session, KEYS.escape, CHOOSE_AGENT);
      await press(session, KEYS.enter, BOX_NAME);
      expect(await press(session, KEYS.enter, PREVIEW)).toContain(command);

      const run = await press(session, KEYS.down, RUN);
      expect(run).toContain(`├─ ${RUN}`);
      const keep = await press(session, KEYS.right + KEYS.up, `├─ ${KEEP}`);
      expect(keep).toContain(command);

      session.terminal.write(KEYS.enter);
      const output = await restoredOutput(session, 0);
      expect(
        output
          .trim()
          .split('\n')
          .map((line) => line.trim()),
      ).toEqual([command, TERMINAL_RESTORED]);
    } finally {
      session.close();
    }
  });

  it('accepts pasted box names and ignores pasted menu shortcuts', async () => {
    const session = openCliTerminal([BINARY, 'wizard'], tmpdir(), ENV);
    try {
      await readFrame(session, CHOOSE_ACTION);
      const selectShell = KEYS.down + KEYS.enter;
      await press(session, PASTE_START + 'q\r' + PASTE_END + selectShell, BOX_NAME);

      const draft = await press(session, PASTE_START + 'q\r-auth' + PASTE_END, 'q-auth');
      expect(draft).toContain(BOX_NAME);

      const preview = await press(session, KEYS.enter, PREVIEW);
      expect(preview).toContain('abx shell q-auth');
      session.terminal.write('q');
      expect(await session.process.exited).toBe(0);
    } finally {
      session.close();
    }
  });

  it('scrolls with the wheel and opens the clicked row after a resize', async () => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      const from = session.output().length;
      session.terminal.resize(38, 7);
      await readFrame(session, CHOOSE_ACTION, from);
      await press(session, '\u001b[<65;5;4M', '├─ Open a shell');
      const menu = await press(session, '\u001b[<64;5;4M', '├─ Launch an agent');
      const preview = await press(session, clickRow(menu, 'List boxes'), PREVIEW);
      expect(preview).toContain('abx ls');
      await press(session, clickRow(preview, RUN), '├─ Run command');
      const kept = await press(session, KEYS.up, `├─ ${KEEP}`);
      expect(kept).toContain('abx ls');
      session.terminal.write(KEYS.enter);
      expect(await restoredOutput(session, 0)).toContain('abx ls');
      expect(session.output()).toContain('\u001b[?1000l');
      expect(session.output()).toContain('\u001b[?1006l');
    } finally {
      session.close();
    }
  });

  it('rejects a pasted name that cannot identify a box', async () => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      await press(session, KEYS.down + KEYS.enter, BOX_NAME);
      const frame = await press(
        session,
        PASTE_START + 'café' + PASTE_END + KEYS.enter,
        INVALID_BOX_NAME,
      );
      expect(frame).toContain(BOX_NAME);
      session.terminal.write(KEYS.ctrlC);
      await restoredOutput(session, 0);
    } finally {
      session.close();
    }
  });

  it('waits for the full preview to fit before executing', async () => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      await press(session, KEYS.down + KEYS.enter, BOX_NAME);
      const name = 'feature-'.repeat(5);
      const command = 'abx shell ' + name;
      await press(session, name + KEYS.enter, PREVIEW);
      await press(session, KEYS.down, '├─ Run command');
      const from = session.output().length;
      session.terminal.resize(23, 5);
      await readFrame(session, 'Resize to run', from);
      await press(session, KEYS.enter + KEYS.up, `├─ ${KEEP}`);
      session.terminal.write(KEYS.enter);
      expect(await restoredOutput(session, 0)).toContain(command);
    } finally {
      session.close();
    }
  });

  it('scrolls image choices in a short terminal and returns to the selected action', async () => {
    const session = openCliTerminal([BINARY, 'wizard'], tmpdir(), ENV);
    try {
      await readFrame(session, CHOOSE_ACTION);
      await press(session, KEYS.end + KEYS.up + KEYS.enter, CHOOSE_IMAGE_AGENT);
      await press(session, KEYS.left, CHOOSE_ACTION);
      const fullMenu = await press(session, KEYS.right, CHOOSE_IMAGE_AGENT);
      expect(fullMenu).toContain(ALL_AGENTS);

      const beforeResize = session.output().length;
      session.terminal.resize(SHORT_TERMINAL.columns, SHORT_TERMINAL.rows);
      const firstPage = await readFrame(session, CHOOSE_IMAGE_AGENT, beforeResize);
      expect(firstPage).toContain(`├─ ${CLAUDE_CODE}`);
      expect(firstPage).not.toContain(ALL_AGENTS);

      const lastPage = await press(session, KEYS.pageDown, ALL_AGENTS);
      expect(lastPage).toContain(`├─ ${ALL_AGENTS}`);
      const backToTop = await press(session, KEYS.pageUp, CLAUDE_CODE);
      expect(backToTop).toContain(`├─ ${CLAUDE_CODE}`);
      expect(backToTop).not.toContain(ALL_AGENTS);

      const preview = await press(session, KEYS.pageDown + KEYS.right, PREVIEW);
      expect(preview.split('\n').map((line) => line.trim())).toContain(`$ ${BUILD_ALL}`);
      const from = session.output().length;
      session.terminal.write(KEYS.enter);
      await session.waitFor(BUILD_ALL, from);
      expect(await session.process.exited).toBe(0);
      expect(stripVTControlCharacters(session.output().slice(from)).trim()).toBe(BUILD_ALL);
    } finally {
      session.close();
    }
  });

  it('restores the terminal before dispatching a confirmed command', async () => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      const preview = await press(session, KEYS.down.repeat(2) + KEYS.enter, PREVIEW);
      expect(preview).toContain('abx ls');
      expect(preview).toContain(`├─ ${KEEP}`);

      const run = await press(session, KEYS.down, RUN);
      expect(run).toContain(`├─ ${RUN}`);
      expect(session.output()).not.toContain(INVALID_HOST);

      session.terminal.write(KEYS.enter);
      const output = await restoredOutput(session, 1);
      expect(output).toContain(INVALID_HOST);
    } finally {
      session.close();
    }
  });

  it.each([
    ['q', 'q'],
    ['Ctrl-C', KEYS.ctrlC],
  ])('quits with %s and restores the shell', async (_name, key) => {
    const session = openWizardInShell();
    try {
      await readFrame(session, CHOOSE_ACTION);
      session.terminal.write(key);
      const output = await restoredOutput(session, 0);
      expect(output).toContain('Cancelled.');
    } finally {
      session.close();
    }
  });
});

function clickRow(frame: string, label: string): string {
  const row = frame.split('\n').findIndex((line) => line.includes(label)) + 1;
  expect(row).toBeGreaterThan(0);
  return '\u001b[<0;6;' + row + 'M';
}

function openWizardInShell(cwd = tmpdir(), options: Array<string> = []): TerminalSession {
  const argv = ['/bin/sh', '-c', WIZARD_SHELL, 'wizard-test-shell', BINARY, ...options];
  return openCliTerminal(argv, cwd, ENV);
}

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

async function restoredOutput(session: TerminalSession, status: number): Promise<string> {
  await session.waitFor(TERMINAL_RESTORED);
  expect(await session.process.exited).toBe(status);

  const output = session.output();
  const restore = EXIT_ALT_BUFFER + SHOW_CURSOR;
  expect(output).toContain(ENTER_ALT_BUFFER + HIDE_CURSOR);
  expect(output).toContain(restore);
  return output.slice(output.indexOf(restore) + restore.length);
}
