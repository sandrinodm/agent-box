import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vite-plus/test';

import type { TuiAuthSubject, TuiSnapshot } from './tui.types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { createTui } from './model.ts';
import { parsePorcelainCount } from './snapshot-repo.ts';
import { visibleCellWidth } from './view-helpers.ts';
import { renderTui } from './view.ts';

function minimalSnapshot(overrides: Partial<TuiSnapshot> = {}): TuiSnapshot {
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
      dirtyCount: 3,
    },
    repoUnavailableReason: null,
    image: {
      present: true,
      template: 'template-a81f',
      agents: ['claude', 'codex'],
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
    renewalsStatus: 'ok',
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
      backendVersion: 'smolvm 1.38.2',
      backendSupported: true,
      backendError: null,
      requirements: [],
      next: [],
    },
    ...overrides,
  };
}

function makeAuthSubjects(count: number): Array<TuiAuthSubject> {
  const ids: ReadonlyArray<TuiAuthSubject['id']> = [...AGENT_NAMES, 'github'];
  return Array.from({ length: count }, (_, index) => {
    const id = ids[index % ids.length] ?? 'claude';
    return {
      id,
      label: `Agent ${index + 1}`,
      inImage: true,
      ready: index % 2 === 0,
      configured: null,
      modes: [],
    };
  });
}

describe('renderTui', () => {
  it('renders a wide split-pane layout with clickable tabs and box rows', () => {
    const tui = createTui(minimalSnapshot());
    const frame = renderTui(tui.view(), 110, 28, false);
    const plain = stripVTControlCharacters(frame.text);
    expect(plain).toContain('[abx]');
    expect(plain).toContain('[1 Repo]');
    expect(plain).toContain('2 All(1)');
    expect(plain).toContain('agent-box · git main @ 3f2a1c9 · ! 3 uncommitted');
    expect(plain).toContain('fix-auth');
    expect(plain).toContain('api.anthropic.com');
    expect(plain).toContain('$ abx -C /repos/agent-box claude fix-auth --no-create');

    const lines = plain.split('\r\n');
    const navRow = lines[0] ?? '';
    const allCol = navRow.indexOf('2 All(1)') + 1;
    expect(frame.targetAt(allCol, 1)).toEqual({ kind: 'section', section: 'all' });

    const boxRowIndex = lines.findIndex((line) => line.includes('├─ ● fix-auth'));
    expect(boxRowIndex).toBeGreaterThan(0);
    expect(frame.targetAt(8, boxRowIndex + 1)).toEqual({ kind: 'row', index: 0 });
  });

  it('stacks cleanly on narrow terminals below 84 columns', () => {
    const tui = createTui(minimalSnapshot());
    const frame = renderTui(tui.view(), 60, 22, false);
    const plain = stripVTControlCharacters(frame.text);
    expect(plain).toContain('Boxes in this workspace (1)');
    expect(plain).toContain('fix-auth');
    expect(plain).not.toContain(' │ ');
  });

  it('escapes raw terminal control sequences in external workspace paths', () => {
    const base = minimalSnapshot();
    const evilPath = '/tmp/evil\u001b[31m\u001b]2;pwn\u0007';
    const firstBox = base.boxes[0];
    expect(firstBox).toBeDefined();
    if (firstBox === undefined) {
      return;
    }

    const tui = createTui(
      minimalSnapshot({
        boxes: [{ ...firstBox, workspacePath: evilPath }],
      }),
    );
    const frame = renderTui(tui.view(), 120, 28, true);
    expect(frame.text).not.toContain('\u001b]2;pwn');
    expect(frame.text).not.toContain('\u0007');
    expect(frame.text).not.toContain('evil\u001b[31m');
    expect(stripVTControlCharacters(frame.text)).toContain(
      String.raw`\u001b[31m\u001b]2;pwn\u0007`,
    );
  });

  it('visually distinguishes unavailable git dirtyCount from a clean tree', () => {
    const base = minimalSnapshot();
    expect(base.repo).not.toBeNull();
    if (base.repo === null) {
      return;
    }

    const unavailableFrame = renderTui(
      createTui(minimalSnapshot({ repo: { ...base.repo, dirtyCount: null } })).view(),
      110,
      24,
      false,
    );
    const cleanFrame = renderTui(
      createTui(minimalSnapshot({ repo: { ...base.repo, dirtyCount: 0 } })).view(),
      110,
      24,
      false,
    );
    const unavailableText = stripVTControlCharacters(unavailableFrame.text);
    const cleanText = stripVTControlCharacters(cleanFrame.text);
    expect(unavailableText).toContain('? status unavailable');
    expect(cleanText).not.toContain('? status unavailable');
    expect(cleanText).not.toContain('uncommitted');
  });

  it('renders repo.warning in the header without breaking row hit coordinates', () => {
    const base = minimalSnapshot();
    expect(base.repo).not.toBeNull();
    if (base.repo === null) {
      return;
    }

    const tui = createTui(
      minimalSnapshot({
        repo: { ...base.repo, warning: 'Copied workspace marker detected' },
      }),
    );
    const frame = renderTui(tui.view(), 110, 28, false);
    const plain = stripVTControlCharacters(frame.text);
    const lines = plain.split('\r\n');
    expect(lines[2]).toContain('⚠ Copied workspace marker detected');

    const boxRowIndex = lines.findIndex((line) => line.includes('├─ ● fix-auth'));
    expect(boxRowIndex).toBeGreaterThan(3);
    expect(frame.targetAt(8, boxRowIndex + 1)).toEqual({ kind: 'row', index: 0 });
    expect(frame.targetAt(8, boxRowIndex)).toBeUndefined();
  });

  it('clips narrow land modal instructions to 1 line and aligns mode click hits', () => {
    const tui = createTui(minimalSnapshot());
    tui.handleKey(0x6c); // 'l' opens land modal
    const frame = renderTui(tui.view(), 40, 20, false);
    const lines = stripVTControlCharacters(frame.text).split('\r\n');
    for (const line of lines) {
      expect(visibleCellWidth(line)).toBeLessThanOrEqual(40);
    }

    const ffRow = lines.findIndex((line) => line.includes('Fast-forward'));
    const squashRow = lines.findIndex((line) => line.includes('Squash'));
    const mergeRow = lines.findIndex((line) => line.includes('Merge'));
    expect(ffRow).toBeGreaterThan(0);
    expect(squashRow).toBe(ffRow + 1);
    expect(mergeRow).toBe(squashRow + 1);
    expect(frame.targetAt(4, ffRow + 1)).toEqual({ kind: 'modal-option', index: 0 });
    expect(frame.targetAt(4, squashRow + 1)).toEqual({ kind: 'modal-option', index: 1 });
    expect(frame.targetAt(4, mergeRow + 1)).toEqual({ kind: 'modal-option', index: 2 });
  });

  it('registers zero hits over footer rows in a short Auth view', () => {
    const tui = createTui(minimalSnapshot({ auth: makeAuthSubjects(7) }));
    tui.handleKey(0x34); // '4' -> Auth
    const rows = 10;
    const cols = 90;
    const frame = renderTui(tui.view(), cols, rows, false);
    const lines = stripVTControlCharacters(frame.text).split('\r\n');
    expect(lines.length).toBe(rows);
    for (const footerRow of [rows - 2, rows - 1, rows]) {
      for (let col = 1; col <= cols; col += 5) {
        expect(frame.targetAt(col, footerRow)).toBeUndefined();
      }
    }
  });

  it('keeps wide CJK/emoji names and colored long modal inputs within terminal width without broken SGR', () => {
    const base = minimalSnapshot();
    const firstBox = base.boxes[0];
    expect(firstBox).toBeDefined();
    expect(base.repo).not.toBeNull();
    if (firstBox === undefined || base.repo === null) {
      return;
    }

    const wideName = '工作区🚀';
    const tui = createTui(
      minimalSnapshot({
        repo: { ...base.repo, name: wideName },
        boxes: [{ ...firstBox, workspaceName: wideName }],
      }),
    );
    tui.handleKey(0x6e); // 'n' -> new-box modal
    for (const ch of 'a-very-long-box-name-with-many-characters-exceeding-width') {
      tui.handleKey(ch.charCodeAt(0));
    }

    const cols = 42;
    const frame = renderTui(tui.view(), cols, 20, true);
    const bodyText = frame.text.replace(/^\u001b\[H/u, '').replace(/\u001b\[J$/u, '');
    const rawLines = bodyText.split('\r\n').map((line) => line.replace(/\u001b\[K$/u, ''));
    for (const rawLine of rawLines) {
      expect(visibleCellWidth(rawLine)).toBeLessThanOrEqual(cols);
      const sgrMatches = Array.from(rawLine.matchAll(/\u001b\[[0-9;]*m/gu), (m) => m[0]);
      const stripped = rawLine.replaceAll(/\u001b\[[0-9;]*m/gu, '');
      expect(stripped).not.toContain('\u001b');
      let open = 0;
      for (const seq of sgrMatches) {
        if (seq === '\u001b[0m') {
          open -= 1;
        } else {
          open += 1;
        }
      }

      expect(open).toBe(0);
    }
  });

  it('renders explicit errors for unavailable renewals and auth inspection failures', () => {
    const authTui = createTui(
      minimalSnapshot({
        authError: 'config.toml is unreadable',
        renewalsStatus: 'unavailable',
        renewalsError: 'smolvm daemon unreachable',
      }),
    );
    authTui.handleKey(0x34); // '4' -> Auth (agents)
    const authPlain = stripVTControlCharacters(renderTui(authTui.view(), 100, 20, false).text);
    expect(authPlain).toContain('Auth inspection error: config.toml is unreadable');

    authTui.handleKey(9); // Tab -> renewals
    const renewalsPlain = stripVTControlCharacters(renderTui(authTui.view(), 100, 20, false).text);
    expect(renewalsPlain).toContain('Could not inspect renewals: smolvm daemon unreachable');
    expect(renewalsPlain).not.toContain('No running boxes with active credential bindings');

    const unprobedTui = createTui(minimalSnapshot({ renewalsStatus: 'unprobed' }));
    unprobedTui.handleKey(0x34); // '4' -> Auth
    unprobedTui.handleKey(9); // Tab -> renewals
    const unprobedPlain = stripVTControlCharacters(
      renderTui(unprobedTui.view(), 100, 20, false).text,
    );
    expect(unprobedPlain).toContain('Press R to inspect live credential bindings and renewals.');

    const rowErrorTui = createTui(
      minimalSnapshot({
        renewalsStatus: 'ok',
        renewals: [
          {
            box: 'fix-auth',
            workspaceId: 'ws-1',
            workspaceName: 'agent-box',
            workspacePath: '/repos/agent-box',
            workspaceKind: 'git',
            inCurrentWorkspace: true,
            machine: 'abx-agent-box-fix-auth',
            worker: 'unknown',
            action: null,
            credentials: [],
            error: 'guest probe timed out',
          },
        ],
      }),
    );
    rowErrorTui.handleKey(0x34);
    rowErrorTui.handleKey(9);
    const rowErrorPlain = stripVTControlCharacters(
      renderTui(rowErrorTui.view(), 110, 20, false).text,
    );
    expect(rowErrorPlain).toContain('err');
    expect(rowErrorPlain).toContain('guest probe timed out');
  });

  it('shows workspace creation hint when Workspaces tab is empty inside a repo', () => {
    const tui = createTui(minimalSnapshot({ workspaces: [] }));
    tui.handleKey(0x35); // '5' -> System
    tui.handleKey(9); // Tab -> Workspaces
    const plain = stripVTControlCharacters(renderTui(tui.view(), 100, 20, false).text);
    expect(plain).toContain('No registered workspaces yet. Press n to create one for this folder.');
  });

  it('counts porcelain v1 -z dirty entries including renames', () => {
    expect(parsePorcelainCount('')).toBe(0);
    expect(parsePorcelainCount(' M a.ts\0?? b.ts\0R  new.ts\0old.ts\0')).toBe(3);
  });
});
