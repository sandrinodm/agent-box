import { describe, expect, it } from 'vite-plus/test';

import type { TuiBox, TuiSnapshot } from './tui.types.ts';

import { KEY_DOWN, KEY_RIGHT, KEY_UP } from '../wizard/tty.ts';
import { createTui, needsRenewalProbe, needsSessionProbe } from './model.ts';

const ENTER = 13;
const TAB = 9;
const ESC = 27;

function char(value: string): number {
  return value.charCodeAt(0);
}

function sampleBox(overrides: Partial<TuiBox> = {}): TuiBox {
  return {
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
    sessions: [
      {
        name: 'claude',
        program: 'claude',
        conversation: '00000000-0000-0000-0000-000000000001',
        conversationState: 'confirmed',
        running: true,
      },
    ],
    message: null,
    ...overrides,
  };
}

function sampleSnapshot(overrides: Partial<TuiSnapshot> = {}): TuiSnapshot {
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
      dirtyCount: 2,
    },
    repoUnavailableReason: null,
    image: {
      present: true,
      template: 'template-a81f',
      agents: ['claude', 'codex'],
      digest: 'sha256:abc',
      guestArch: 'arm64',
      metadataVersion: 2,
      artifactDigest: 'sha256:def',
    },
    boxes: [
      sampleBox(),
      sampleBox({
        name: 'stripe-webhooks',
        workspaceId: 'ws-2',
        workspaceName: 'frontier',
        workspacePath: '/repos/frontier',
        workspaceKind: 'git',
        inCurrentWorkspace: false,
        machine: 'abx-frontier-stripe-webhooks',
        branch: 'agent/stripe-webhooks',
        base: '8d9b210000000000000000000000000000000000',
        network: { mode: 'restricted', hosts: ['api.openai.com'] },
        agents: ['codex'],
        access: ['codex (masked)'],
        sessions: [
          {
            name: 'codex',
            program: 'codex',
            conversation: '00000000-0000-0000-0000-000000000002',
            conversationState: 'confirmed',
            running: true,
          },
        ],
      }),
    ],
    sessionsProbed: false,
    auth: [
      {
        id: 'claude',
        label: 'Claude Code',
        inImage: true,
        ready: true,
        configured: { provider: 'anthropic', mode: 'api-key', access: 'masked', profile: null },
        modes: [
          {
            provider: 'anthropic',
            mode: 'api-key',
            kind: 'credential',
            access: 'masked',
            status: 'verified',
            configured: true,
            description: 'Verified on active template.',
          },
        ],
      },
      {
        id: 'codex',
        label: 'Codex',
        inImage: true,
        ready: true,
        configured: { provider: 'openai', mode: 'device', access: 'masked', profile: 'work' },
        modes: [
          {
            provider: 'openai',
            mode: 'device',
            kind: 'host-login',
            access: 'masked',
            status: 'verified',
            configured: true,
            description: 'Host login.',
          },
        ],
      },
      {
        id: 'github',
        label: 'GitHub',
        inImage: true,
        ready: false,
        configured: null,
        modes: [],
      },
    ],
    authError: null,
    renewals: [
      {
        box: 'stripe-webhooks',
        workspaceId: 'ws-2',
        workspaceName: 'frontier',
        workspacePath: '/repos/frontier',
        workspaceKind: 'git',
        inCurrentWorkspace: false,
        machine: 'running',
        worker: 'running',
        action: null,
        error: null,
        credentials: [{ agent: 'codex', state: 'delivered', expiresAt: null }],
      },
    ],
    renewalsStatus: 'ok',
    renewalsError: null,
    workspaces: [
      {
        id: 'ws-1',
        name: 'agent-box',
        kind: 'git',
        path: '/repos/agent-box',
        status: 'ok',
        boxes: { live: 1, archived: 0 },
        current: true,
        message: null,
      },
      {
        id: 'ws-2',
        name: 'frontier',
        kind: 'git',
        path: '/repos/frontier',
        status: 'missing-folder',
        boxes: { live: 1, archived: 2 },
        current: false,
        message: null,
      },
    ],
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
    ...overrides,
  };
}

describe('createTui', () => {
  it('opens on repo when inside a workspace and falls back to all outside one', () => {
    const inRepo = createTui(sampleSnapshot());
    expect(inRepo.view().section).toBe('repo');
    expect(inRepo.view().repoBoxes.map((box) => box.name)).toEqual(['fix-auth']);

    const inHome = createTui(
      sampleSnapshot({
        repo: null,
        repoUnavailableReason: 'abx does not use $HOME as a workspace.',
      }),
    );
    expect(inHome.view().section).toBe('all');
    expect(inHome.handleKey(char('1'))).toBe('redraw');
    expect(inHome.view().section).toBe('all');
    expect(inHome.view().notice?.message).toContain('$HOME');
  });

  it('attaches with canonical -C, --no-create, and expectedTarget for current and foreign boxes', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleKey(ENTER)).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/agent-box', 'claude', 'fix-auth', '--no-create'],
      command: 'abx -C /repos/agent-box claude fix-auth --no-create',
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
        checkoutPath: '/repos/agent-box',
        checkoutRef: 'refs/heads/main',
      },
    });

    expect(tui.handleKey(char('2'))).toBe('redraw');
    expect(tui.handleKey(KEY_DOWN)).toBe('redraw');
    expect(tui.handleKey(ENTER)).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/frontier', 'codex', 'stripe-webhooks', '--no-create'],
      command: 'abx -C /repos/frontier codex stripe-webhooks --no-create',
      expectedTarget: {
        workspaceId: 'ws-2',
        workspaceKind: 'git',
        workspacePath: '/repos/frontier',
        checkoutPath: '/repos/frontier',
      },
    });
  });

  it('triggers lazy session and renewal probes when entering those tabs', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleKey(char('3'))).toEqual({ kind: 'refresh', probeSessions: true });
    expect(tui.handleKey(char('4'))).toBe('redraw');
    expect(tui.handleKey(TAB)).toEqual({ kind: 'refresh', probeRenewals: true });
  });

  it('creates a new box with non-empty unique validated name, network toggle, and expectedTarget', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleKey(char('n'))).toBe('redraw');
    expect(tui.isTextInput()).toBe(true);

    // Empty name is rejected.
    expect(tui.handleKey(ENTER)).toBe('redraw');
    expect(tui.view().modal).toMatchObject({ kind: 'new-box', error: 'Enter a box name.' });

    // Existing box name in current workspace is rejected.
    for (const letter of 'fix-auth') {
      tui.handleKey(char(letter));
    }

    expect(tui.handleKey(ENTER)).toBe('redraw');
    expect(tui.view().modal).toMatchObject({
      kind: 'new-box',
      error: 'Box fix-auth already exists in this workspace.',
    });

    tui.handleKey(ESC);
    expect(tui.view().modal).toBeNull();

    // Invalid uppercase name is rejected.
    tui.handleKey(char('n'));
    tui.handleKey(KEY_DOWN); // codex
    tui.handleKey(TAB); // --net off
    for (const letter of 'Bad') {
      tui.handleKey(char(letter));
    }

    expect(tui.handleKey(ENTER)).toBe('redraw');
    expect(tui.view().modal).toMatchObject({
      kind: 'new-box',
      error: expect.stringContaining('lowercase'),
    });

    tui.handleKey(ESC);
    tui.handleKey(char('n'));
    tui.handleKey(KEY_DOWN);
    tui.handleKey(TAB);
    for (const letter of 'oauth-fix') {
      tui.handleKey(char(letter));
    }

    expect(tui.handleKey(ENTER)).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/agent-box', 'codex', 'oauth-fix', '--net', 'off'],
      command: 'abx -C /repos/agent-box codex oauth-fix --net off',
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
        checkoutPath: '/repos/agent-box',
        checkoutRef: 'refs/heads/main',
        createBoxName: 'oauth-fix',
      },
      boxConstraint: {
        kind: 'create',
        target: {
          workspaceId: 'ws-1',
          workspaceKind: 'git',
          workspacePath: '/repos/agent-box',
          checkoutPath: '/repos/agent-box',
          checkoutRef: 'refs/heads/main',
        },
      },
    });
  });

  it('omits branch name suggestion in New Box modal when a box with that name already exists', () => {
    const snapshot = sampleSnapshot();
    const tui = createTui({
      ...snapshot,
      repo: snapshot.repo ? { ...snapshot.repo, branch: 'fix-auth' } : null,
    });
    expect(tui.handleKey(char('n'))).toBe('redraw');
    expect(tui.view().modal).toMatchObject({ kind: 'new-box', name: '', cursor: 0 });
  });

  it('opens a new named session inside a running box from Sessions with --no-create', () => {
    const tui = createTui(sampleSnapshot({ sessionsProbed: true }));
    tui.handleKey(char('3'));
    tui.handleKey(KEY_DOWN); // frontier/stripe-webhooks
    expect(tui.handleKey(char('n'))).toBe('redraw');
    expect(tui.view().modal?.kind).toBe('new-session');
    expect(tui.view().previewCommand).toBe(
      'abx -C /repos/frontier shell stripe-webhooks --no-create -s inspect',
    );
    expect(tui.handleKey(ENTER)).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/frontier', 'shell', 'stripe-webhooks', '--no-create', '-s', 'inspect'],
      command: 'abx -C /repos/frontier shell stripe-webhooks --no-create -s inspect',
      expectedTarget: {
        workspaceId: 'ws-2',
        workspaceKind: 'git',
        workspacePath: '/repos/frontier',
        checkoutPath: '/repos/frontier',
      },
    });
  });

  it('reviews fast-forward changes directly with d', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleKey(char('d'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'diff', 'fix-auth'],
      pauseAfter: true,
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
      },
    });
  });

  it.each([
    { mode: 'fast-forward', index: 0, flags: [] },
    { mode: 'squash', index: 1, flags: ['--squash'] },
    { mode: 'merge', index: 2, flags: ['--merge'] },
  ])('reviews and lands in $mode mode', ({ index, flags }) => {
    const tui = createTui(sampleSnapshot());
    for (const [key, verb] of [
      ['D', 'diff'],
      ['l', 'land'],
    ] as const) {
      expect(tui.handleKey(char(key))).toBe('redraw');
      expect(tui.view().modal).toMatchObject({ kind: 'landing-mode', verb });
      expect(tui.handleClick({ kind: 'modal-option', index })).toBe('redraw');
      const args = ['-C', '/repos/agent-box', verb, 'fix-auth', ...flags];
      expect(tui.view().previewCommand).toBe(['abx', ...args].join(' '));
      expect(tui.handleKey(ENTER)).toMatchObject({ kind: 'run', args, pauseAfter: true });
    }
  });

  it('carries the UUID of the box in the confirmation even if a new snapshot replaces it', () => {
    const snapshot = sampleSnapshot();
    const tui = createTui(snapshot);
    tui.handleKey(char('r'));
    tui.handleKey(char('f'));
    tui.updateSnapshot({
      ...snapshot,
      boxes: [sampleBox({ id: '22222222-2222-4222-8222-222222222222' })],
    });
    expect(tui.handleKey(ENTER)).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'rm', 'fix-auth', '--force'],
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
      },
      boxConstraint: { kind: 'remove', boxId: snapshot.boxes[0]?.id },
    });
  });

  it('stops running boxes across workspaces', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleKey(char('X'))).toMatchObject({
      kind: 'run',
      args: ['stop', '--all'],
      pauseAfter: false,
    });
  });

  it('dispatches auth set, login with --profile, github help, verify, refresh, revoke and system actions', () => {
    const tui = createTui(sampleSnapshot());
    tui.handleKey(char('4'));
    expect(tui.handleKey(char('c'))).toMatchObject({
      kind: 'run',
      args: ['auth', 'set', 'claude'],
    });
    expect(tui.handleKey(char('v'))).toMatchObject({
      kind: 'run',
      args: ['auth', 'verify', 'claude'],
    });

    tui.handleKey(KEY_DOWN); // codex
    expect(tui.handleKey(char('o'))).toMatchObject({
      kind: 'run',
      args: [
        'auth',
        'login',
        'codex',
        '--provider',
        'openai',
        '--mode',
        'device',
        '--profile',
        'work',
      ],
    });

    tui.handleKey(KEY_DOWN); // github
    expect(tui.view().previewCommand).toBe('abx help auth github');
    expect(tui.handleKey(char('c'))).toMatchObject({
      kind: 'run',
      args: ['help', 'auth', 'github'],
      pauseAfter: true,
      summary: 'Show GitHub authentication help',
    });
    expect(tui.handleKey(ENTER)).toMatchObject({
      kind: 'run',
      args: ['help', 'auth', 'github'],
    });

    tui.handleKey(TAB); // renewals
    expect(tui.handleKey(char('f'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/frontier', 'auth', 'refresh', 'stripe-webhooks'],
      expectedTarget: {
        workspaceId: 'ws-2',
        workspaceKind: 'git',
        workspacePath: '/repos/frontier',
      },
    });
    expect(tui.handleKey(char('x'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/frontier', 'auth', 'revoke', 'stripe-webhooks'],
      expectedTarget: {
        workspaceId: 'ws-2',
        workspaceKind: 'git',
        workspacePath: '/repos/frontier',
      },
    });

    tui.handleKey(char('5'));
    expect(tui.handleKey(char('b'))).toMatchObject({ kind: 'run', args: ['image', 'build'] });
    expect(tui.handleKey(char('B'))).toMatchObject({
      kind: 'run',
      args: ['image', 'build', '--rebuild'],
    });
    tui.handleKey(TAB); // workspaces
    tui.handleKey(KEY_DOWN); // frontier
    expect(tui.handleKey(char('l'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'workspace', 'link', 'ws-2'],
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
      },
    });
  });

  it('rejects orphan missing-state boxes named --all on every action and previews ls --all', () => {
    const orphan = sampleBox({
      name: '--all',
      status: 'missing-state',
      machine: 'abx-orphan-vm',
      agents: [],
      branch: null,
      inCurrentWorkspace: false,
      workspacePath: undefined,
      workspaceKind: undefined,
      message: 'Orphan smolvm machine',
    });
    const tui = createTui(sampleSnapshot({ boxes: [orphan] }));
    tui.handleKey(char('2')); // All Boxes
    expect(tui.view().previewCommand).toBe('abx ls --all');

    for (const key of [ENTER, char('s'), char('S'), char('d'), char('l'), char('x'), char('r')]) {
      expect(tui.handleKey(key)).toBe('redraw');
      expect(tui.view().modal).toBeNull();
      expect(tui.view().notice).toEqual({
        kind: 'error',
        message:
          'Orphan machine abx-orphan-vm has no host state; inspect or delete it with smolvm.',
      });
    }
  });

  it('allows error boxes only for force removal and incomplete boxes for attach and removal', () => {
    const broken = sampleBox({
      name: 'broken-box',
      status: 'error',
      message: 'Unavailable machine',
    });
    const incomplete = sampleBox({
      name: 'recover-box',
      status: 'incomplete',
    });
    const tui = createTui(sampleSnapshot({ boxes: [broken, incomplete] }));
    expect(tui.view().previewCommand).toBe('abx -C /repos/agent-box rm broken-box --force');
    expect(tui.handleKey(ENTER)).toBe('redraw');
    expect(tui.view().notice?.kind).toBe('error');
    expect(tui.handleKey(char('r'))).toBe('redraw');
    expect(tui.view().modal).toMatchObject({ kind: 'remove', force: true });
    tui.handleKey(ESC);

    tui.handleKey(KEY_DOWN); // incomplete
    expect(tui.handleKey(char('d'))).toBe('redraw');
    expect(tui.handleKey(char('l'))).toBe('redraw');
    expect(tui.handleKey(char('x'))).toBe('redraw');
    expect(tui.handleKey(char('S'))).toBe('redraw');
    expect(tui.handleKey(ENTER)).toMatchObject({
      kind: 'attach',
      args: ['-C', '/repos/agent-box', 'claude', 'recover-box', '--no-create'],
    });
  });

  it('refuses removal when the snapshot could not read the box UUID', () => {
    const broken = sampleBox({ status: 'error', id: undefined, message: 'Corrupt state file' });
    const tui = createTui(sampleSnapshot({ boxes: [broken] }));
    expect(tui.handleKey(char('r'))).toBe('redraw');
    expect(tui.view().modal).toBeNull();
    expect(tui.view().notice?.message).toContain('Cannot verify the identity');
  });

  it('refuses foreign boxes with missing workspacePath instead of falling back to cwd', () => {
    const missingPath = sampleBox({
      name: 'orphan-path',
      workspaceId: 'ws-3',
      workspaceName: 'lost-repo',
      workspacePath: undefined,
      workspaceKind: 'git',
      inCurrentWorkspace: false,
    });
    const tui = createTui(sampleSnapshot({ boxes: [missingPath] }));
    tui.handleKey(char('2'));
    expect(tui.view().previewCommand).toBe('abx ls --all');
    expect(tui.handleKey(ENTER)).toBe('redraw');
    expect(tui.view().notice?.kind).toBe('error');
    expect(tui.view().notice?.message).toContain('no recorded folder path');
    expect(tui.handleKey(char('x'))).toBe('redraw');
    expect(tui.view().notice?.kind).toBe('error');
  });

  it('passes --no-git on forced-scratch renewals and rejects errored renewal rows', () => {
    const snapshot = sampleSnapshot({
      repo: {
        kind: 'scratch',
        workspaceId: 'ws-1',
        name: 'agent-box',
        workspacePath: '/repos/agent-box',
        checkoutPath: '/repos/agent-box',
        branch: null,
        head: null,
        dirtyCount: null,
      },
      renewals: [
        {
          box: 'fix-auth',
          workspaceId: 'ws-1',
          workspaceName: 'agent-box',
          workspacePath: '/repos/agent-box',
          workspaceKind: 'scratch',
          inCurrentWorkspace: true,
          machine: 'running',
          worker: 'running',
          action: null,
          error: null,
          credentials: [{ agent: 'codex', state: 'delivered', expiresAt: null }],
        },
        {
          box: 'broken-renewal',
          workspaceId: 'ws-2',
          workspaceName: 'frontier',
          workspacePath: '/repos/frontier',
          workspaceKind: 'git',
          inCurrentWorkspace: false,
          machine: 'running',
          worker: 'unknown',
          action: null,
          error: 'Socket timed out',
          credentials: [],
        },
      ],
    });
    const tui = createTui(snapshot);
    tui.handleKey(char('4'));
    tui.handleKey(TAB); // renewals

    expect(tui.view().previewCommand).toBe(
      'abx -C /repos/agent-box --no-git auth refresh fix-auth',
    );
    expect(tui.handleKey(char('f'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', '--no-git', 'auth', 'refresh', 'fix-auth'],
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'scratch',
        workspacePath: '/repos/agent-box',
      },
    });

    tui.handleKey(KEY_DOWN); // broken-renewal
    expect(tui.view().previewCommand).toBe('abx auth status');
    expect(tui.handleKey(char('f'))).toBe('redraw');
    expect(tui.view().notice).toEqual({
      kind: 'error',
      message: 'Renewal inspection failed for broken-renewal; refresh before acting.',
    });
    expect(tui.handleKey(char('x'))).toBe('redraw');
    expect(tui.view().notice).toEqual({
      kind: 'error',
      message: 'Renewal inspection failed for broken-renewal; refresh before acting.',
    });
  });

  it('preserves selection by identity across re-sorts and guards mutations when selection vanishes', () => {
    const boxA = sampleBox({ name: 'alpha', state: 'running' });
    const boxB = sampleBox({ name: 'beta', state: 'running' });
    const tui = createTui(sampleSnapshot({ boxes: [boxA, boxB] }));
    expect(tui.view().selectedIndex).toBe(0);

    // Stopping alpha re-sorts it below beta; alpha stays selected without shift warning.
    const resorted = sampleSnapshot({
      boxes: [boxB, { ...boxA, state: 'stopped' }],
    });
    tui.updateSnapshot(resorted, { kind: 'info', message: 'Refreshed environment state.' });
    expect(tui.view().selectedIndex).toBe(1);
    expect(tui.view().repoBoxes[tui.view().selectedIndex]?.name).toBe('alpha');
    expect(tui.handleKey(char('x'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'stop', 'alpha'],
    });

    // Removing alpha makes selection vanish into beta and triggers the one-shot shift guard.
    const removed = sampleSnapshot({ boxes: [boxB] });
    tui.updateSnapshot(removed, { kind: 'info', message: 'Refreshed environment state.' });
    expect(tui.view().selectedIndex).toBe(0);
    expect(tui.view().notice?.message).toContain('no longer present');

    // First press of x is blocked with confirmation notice.
    expect(tui.handleKey(char('x'))).toBe('redraw');
    expect(tui.view().notice?.message).toContain('Selection changed after refresh');

    // Second press of x executes on beta.
    expect(tui.handleKey(char('x'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'stop', 'beta'],
    });
  });

  it('allows creating the first workspace on an empty Workspaces tab and previews link flags accurately', () => {
    const emptyWs = createTui(sampleSnapshot({ workspaces: [] }));
    emptyWs.handleKey(char('5'));
    emptyWs.handleKey(TAB); // workspaces
    expect(emptyWs.view().previewCommand).toBe('abx -C /repos/agent-box workspace new');
    expect(emptyWs.handleKey(char('n'))).toMatchObject({
      kind: 'run',
      args: ['-C', '/repos/agent-box', 'workspace', 'new'],
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
      },
    });

    const scratchWs = createTui(
      sampleSnapshot({
        repo: {
          kind: 'scratch',
          workspaceId: 'ws-1',
          name: 'agent-box',
          workspacePath: '/repos/agent-box',
          checkoutPath: '/repos/agent-box',
          branch: null,
          head: null,
          dirtyCount: null,
        },
      }),
    );
    scratchWs.handleKey(char('5'));
    scratchWs.handleKey(TAB);
    expect(scratchWs.view().previewCommand).toBe(
      'abx -C /repos/agent-box --no-git workspace link ws-1',
    );
  });

  it('previews root-shell sessions with --root and --no-create matching actual dispatch', () => {
    const rootBox = sampleBox({
      sessions: [
        {
          name: 'root-shell',
          program: 'root-shell',
          conversation: '00000000-0000-0000-0000-000000000003',
          conversationState: 'confirmed',
          running: true,
        },
      ],
    });
    const tui = createTui(sampleSnapshot({ boxes: [rootBox], sessionsProbed: true }));
    tui.handleKey(char('3'));
    expect(tui.view().previewCommand).toBe(
      'abx -C /repos/agent-box shell fix-auth --no-create --root',
    );
    expect(tui.handleKey(ENTER)).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/agent-box', 'shell', 'fix-auth', '--no-create', '--root'],
      command: 'abx -C /repos/agent-box shell fix-auth --no-create --root',
      expectedTarget: {
        workspaceId: 'ws-1',
        workspaceKind: 'git',
        workspacePath: '/repos/agent-box',
        checkoutPath: '/repos/agent-box',
        checkoutRef: 'refs/heads/main',
      },
    });
  });

  it('scopes needsSessionProbe and needsRenewalProbe to the active section and sub-tab', () => {
    expect(needsSessionProbe({ section: 'sessions', boxSubTab: 'overview' })).toBe(true);
    expect(needsSessionProbe({ section: 'repo', boxSubTab: 'sessions' })).toBe(true);
    expect(needsSessionProbe({ section: 'all', boxSubTab: 'sessions' })).toBe(true);
    expect(needsSessionProbe({ section: 'repo', boxSubTab: 'overview' })).toBe(false);
    expect(needsSessionProbe({ section: 'auth', boxSubTab: 'sessions' })).toBe(false);
    expect(needsSessionProbe({ section: 'system', boxSubTab: 'sessions' })).toBe(false);

    expect(needsRenewalProbe({ section: 'auth', authSubTab: 'renewals' })).toBe(true);
    expect(needsRenewalProbe({ section: 'auth', authSubTab: 'agents' })).toBe(false);
    expect(needsRenewalProbe({ section: 'repo', authSubTab: 'renewals' })).toBe(false);
  });

  it('handles mouse clicks on sections, subtabs and rows', () => {
    const tui = createTui(sampleSnapshot());
    expect(tui.handleClick({ kind: 'section', section: 'all' })).toBe('redraw');
    expect(tui.handleClick({ kind: 'row', index: 1 })).toBe('redraw');
    expect(tui.view().selectedIndex).toBe(1);
    expect(tui.handleClick({ kind: 'row', index: 1 })).toEqual({
      kind: 'attach',
      args: ['-C', '/repos/frontier', 'codex', 'stripe-webhooks', '--no-create'],
      command: 'abx -C /repos/frontier codex stripe-webhooks --no-create',
      expectedTarget: {
        workspaceId: 'ws-2',
        workspaceKind: 'git',
        workspacePath: '/repos/frontier',
        checkoutPath: '/repos/frontier',
      },
    });
    expect(tui.handleKey(KEY_UP)).toBe('redraw');
    expect(tui.handleKey(KEY_RIGHT)).toBe('unchanged');
  });
});
