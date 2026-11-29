import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tty from 'node:tty';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:tty', { spy: true });

import type { TuiSnapshot } from './tui/tui.types.ts';
import type { WizardTty } from './wizard/tty.ts';

import { runCli } from '../app.ts';
import { activityOpen, beginActivity, redirectProgress, step } from '../output/progress.ts';
import { fixturePlatform } from '../platform/platform.fixture.ts';
import { runTui, waitForEnter } from './tui.ts';

const ENTER = 13;
const QUIT = 'q'.charCodeAt(0);
const STOP_ALL = 'X'.charCodeAt(0);
const DIFF = 'd'.charCodeAt(0);

function makeSnapshot(): TuiSnapshot {
  return {
    directory: undefined,
    repo: {
      kind: 'git',
      workspaceId: 'ws-1',
      name: 'agent-box',
      workspacePath: '/repos/agent-box',
      checkoutPath: '/repos/agent-box',
      branch: 'main',
      head: '3f2a1c9000000000000000000000000000000000',
      dirtyCount: 0,
    },
    repoUnavailableReason: null,
    image: {
      present: true,
      template: 'template-a81f',
      agents: ['claude'],
      digest: 'sha256:abc',
      guestArch: 'arm64',
      metadataVersion: 2,
      artifactDigest: null,
    },
    boxes: [
      {
        name: 'fix-auth',
        id: '11111111-1111-4111-8111-111111111111',
        workspaceId: 'ws-1',
        workspaceName: 'agent-box',
        workspacePath: '/repos/agent-box',
        workspaceKind: 'git',
        inCurrentWorkspace: true,
        status: 'ready',
        state: 'running',
        machine: 'abx-agent-box-fix-auth',
        branch: 'agent/fix-auth',
        base: '3f2a1c9000000000000000000000000000000000',
        landed: null,
        network: { mode: 'restricted', hosts: ['api.anthropic.com'] },
        agents: ['claude'],
        access: ['claude (masked)'],
        sessions: [],
        message: null,
      },
    ],
    sessionsProbed: false,
    auth: [],
    authError: null,
    renewals: [],
    renewalsStatus: 'unprobed',
    renewalsError: null,
    workspaces: [],
    host: {
      os: 'darwin',
      arch: 'arm64',
      guestArch: 'arm64',
      support: 'supported',
      homePath: '/Users/me/.abx',
      homeLayout: 2,
      homeExists: true,
      backendVersion: 'smolvm 1.37.0',
      backendSupported: true,
      backendError: null,
      requirements: [],
      next: [],
    },
  };
}

const unavailable = (): never => {
  throw new Error('Unexpected native host call.');
};

type FakeTerminal = {
  tty: WizardTty;
  events: Array<string>;
  writes: Array<string>;
};

type FakeTerminalOptions = {
  beginResults?: Array<boolean>;
  waitForEnter?: (() => void) | undefined;
};

function fakeTerminal(keys: Array<number>, options: FakeTerminalOptions = {}): FakeTerminal {
  let cursor = 0;
  let beginCursor = 0;
  const events: Array<string> = [];
  const writes: Array<string> = [];
  return {
    events,
    writes,
    tty: {
      begin: () => {
        events.push('begin');
        return options.beginResults?.[beginCursor++] ?? true;
      },
      end: () => {
        events.push('end');
      },
      readKey: () => keys[cursor++] ?? QUIT,
      columns: () => 100,
      rows: () => 28,
      clickColumn: () => 0,
      clickRow: () => 0,
      write: (message) => {
        writes.push(message);
      },
      waitForEnter: options.waitForEnter,
    },
  };
}

describe('runTui', () => {
  it('restores the terminal before attaching to a box', () => {
    const mock = fakeTerminal([ENTER]);
    const dispatched: Array<Array<string>> = [];
    const status = runTui(
      mock.tty,
      (args) => {
        dispatched.push(args);
        return 0;
      },
      () => makeSnapshot(),
      { color: false },
    );
    expect(status).toBe(0);
    expect(mock.events).toEqual(['begin', 'end']);
    expect(dispatched).toEqual([['-C', '/repos/agent-box', 'claude', 'fix-auth', '--no-create']]);
  });

  it('restores the terminal when initial snapshot loading throws', () => {
    const mock = fakeTerminal([]);
    expect(() =>
      runTui(
        mock.tty,
        () => 0,
        () => {
          throw new Error('snapshot failed');
        },
        { color: false },
      ),
    ).toThrow('snapshot failed');
    expect(mock.events).toEqual(['begin', 'end']);
  });

  it('returns status 1 and writes escaped diagnostics when terminal restoration fails', () => {
    const mock = fakeTerminal([STOP_ALL], { beginResults: [true, false] });
    const status = runTui(
      mock.tty,
      () => {
        throw new Error('bad \u001b]52;c;evil\u0007 target');
      },
      () => makeSnapshot(),
      { color: false },
    );
    expect(status).toBe(1);
    const written = mock.writes.join('');
    expect(written).toContain('abx: bad ');
    expect(written).not.toContain('\u001b]52;c;evil\u0007');
    expect(written).toContain('abx: Could not restore the TUI terminal.\n');
  });

  it('keeps the TUI open with an error notice when attach target verification fails', () => {
    const mock = fakeTerminal([ENTER, QUIT]);
    const dispatched: Array<Array<string>> = [];
    const status = runTui(
      mock.tty,
      (args) => {
        dispatched.push(args);
        return 0;
      },
      () => makeSnapshot(),
      {
        color: false,
        verifyTarget: () => {
          throw new Error('Workspace target changed.');
        },
      },
    );
    expect(status).toBe(0);
    expect(dispatched).toEqual([]);
    expect(mock.events).toEqual(['begin', 'end']);
    expect(mock.writes.at(-1)).toContain('Workspace target changed.');
  });

  it('suspends, runs maintenance commands, restores cwd, refreshes, and returns to the TUI', () => {
    const temp = mkdtempSync(join(tmpdir(), 'abx-tui-cwd-'));
    const original = process.cwd();
    const mock = fakeTerminal([STOP_ALL, DIFF, QUIT]);
    const dispatched: Array<Array<string>> = [];
    let pauses = 0;
    let loads = 0;
    try {
      const status = runTui(
        mock.tty,
        (args) => {
          dispatched.push(args);
          process.chdir(temp);
          return 0;
        },
        () => {
          loads += 1;
          return makeSnapshot();
        },
        {
          color: false,
          pause: () => {
            pauses += 1;
          },
        },
      );
      expect(status).toBe(0);
      expect(process.cwd()).toBe(original);
      expect(dispatched).toEqual([
        ['stop', '--all'],
        ['-C', '/repos/agent-box', 'diff', 'fix-auth'],
      ]);
      expect(pauses).toBe(1);
      expect(loads).toBe(3);
      expect(mock.events).toEqual(['begin', 'end', 'begin', 'end', 'begin', 'end']);
    } finally {
      process.chdir(original);
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('escapes main-screen error output and stops open progress spinners when maintenance throws', () => {
    const stops: Array<string> = [];
    redirectProgress({
      interactive: () => true,
      color: () => false,
      write: () => undefined,
      ticker: {
        start: () => undefined,
        print: () => undefined,
        stop: () => {
          stops.push('stop');
        },
      },
    });
    const mock = fakeTerminal([DIFF, QUIT]);
    try {
      const status = runTui(
        mock.tty,
        () => {
          beginActivity('Diffing', 'fix-auth');
          step('Reading diff');
          throw new Error('escape \u001b[31mred\u001b[0m');
        },
        () => makeSnapshot(),
        { color: false, pause: () => undefined },
      );
      expect(status).toBe(0);
      expect(activityOpen()).toBe(false);
      expect(stops).toEqual(['stop']);
      const mainScreen = mock.writes.join('');
      expect(mainScreen).toContain('abx: escape ');
      expect(mainScreen).not.toContain('\u001b[31mred\u001b[0m');
    } finally {
      redirectProgress();
    }
  });

  it('uses terminal.waitForEnter when available and retries transient read errors in fallback', () => {
    let waited = 0;
    const mock = fakeTerminal([DIFF, QUIT], {
      waitForEnter: () => {
        waited += 1;
      },
    });
    const status = runTui(
      mock.tty,
      () => 0,
      () => makeSnapshot(),
      { color: false },
    );
    expect(status).toBe(0);
    expect(waited).toBe(1);

    const outcomes: Array<string | number> = ['EINTR', 'EAGAIN', 'EWOULDBLOCK', 0x78, 0x0a];
    let calls = 0;
    waitForEnter((buffer) => {
      const next = outcomes[calls++];
      if (typeof next === 'string') {
        throw Object.assign(new Error(next), { code: next });
      }

      if (next === undefined) {
        return 0;
      }

      buffer[0] = next;
      return 1;
    });
    expect(calls).toBe(5);
  });

  it('opens the TUI on bare abx when stdin and stdout are TTYs, and prints help otherwise', () => {
    const root = mkdtempSync(join(tmpdir(), 'abx-tui-bare-'));
    const home = join(root, 'home');
    const workspace = mkdtempSync(join(root, 'work-'));
    const originalCwd = process.cwd();
    const originalHome = process.env.ABX_HOME;
    const mock = fakeTerminal([QUIT]);
    const native = {
      spawnWorker: unavailable,
      replace: unavailable,
      lock: { acquire: unavailable, release: unavailable },
      terminal: mock.tty,
    };

    try {
      process.env.ABX_HOME = home;
      process.chdir(workspace);

      const isatty = vi.spyOn(tty, 'isatty').mockReturnValue(true);
      try {
        expect(runCli([], native, fixturePlatform())).toBe(0);
        expect(mock.events).toEqual(['begin', 'end']);
        expect(existsSync(home)).toBe(false);
        expect(readdirSync(workspace)).toEqual([]);
      } finally {
        isatty.mockRestore();
      }

      const piped = vi.spyOn(tty, 'isatty').mockReturnValue(false);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(runCli([], native, fixturePlatform())).toBe(0);
        expect(log.mock.calls.map(([line]) => String(line)).join('\n')).toContain('Start here');
      } finally {
        log.mockRestore();
        piped.mockRestore();
      }
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) {
        delete process.env.ABX_HOME;
      } else {
        process.env.ABX_HOME = originalHome;
      }

      rmSync(root, { recursive: true, force: true });
    }
  });
});
