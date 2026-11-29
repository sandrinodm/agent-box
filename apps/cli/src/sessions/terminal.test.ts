import type { FakeVm } from '@agent-box/smolvm/testing';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { GUEST_SESSION_PATH, sessionWrapCommand } from '@agent-box/guest';
import { runGuestCommand } from '@agent-box/guest/testing';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import type { Session } from './session.types.ts';

import { getAgent } from '../agents.ts';
import { prepareTerminal } from './terminal.ts';

const FIRST_ID = '5ed96777-8294-47ca-83d8-036f78106afb';
const CLAUDE = getAgent('claude');
const PENDING: Session = {
  name: 'claude',
  program: 'claude',
  term: 'xterm-256color',
  conversation: FIRST_ID,
  conversationState: 'pending',
};
const FAREWELL = { ended: 'session ended', detached: 'session detached' };
const OPTIONS = {
  command: [],
  root: false,
  session: PENDING.name,
  agent: CLAUDE,
  farewell: FAREWELL,
};
// /usr/local/libexec/abx-session wrap SOCKET ENDED DETACHED --, then the dtach argv.
const WRAPPER_WORDS = 6;

describe('prepareTerminal', () => {
  it('records the first Claude launch as pending', () => {
    const fixture = terminalFixture();
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: undefined });
    if (prepared.session === undefined) {
      throw new Error('Expected a session record before terminal handoff');
    }

    expect(prepared.session.conversationState).toBe('pending');
    expect(prepared.invocation.args.slice(-2)).toEqual([
      '--session-id',
      prepared.session.conversation,
    ]);
    expect(fixture.probes).toEqual([]);
  });

  it('reuses a pending ID for competing launches or a failed first launch', () => {
    const first = terminalFixture();
    const second = terminalFixture();
    const prepared = prepareTerminal(first.vm, { ...OPTIONS, previous: PENDING });
    const competing = prepareTerminal(second.vm, { ...OPTIONS, previous: PENDING });
    expect(prepared.session).toEqual(competing.session);
    expect(prepared.invocation.args.slice(-2)).toEqual(['--session-id', FIRST_ID]);
    expect(competing.invocation.args.slice(-2)).toEqual(['--session-id', FIRST_ID]);
    expect(first.probes).toEqual([FIRST_ID]);
    expect(second.probes).toEqual([FIRST_ID]);
  });

  it('promotes a pending Claude ID only after finding its exact transcript', () => {
    const fixture = terminalFixture({ probeCode: 0 });
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: PENDING });
    expect(fixture.probes).toEqual([FIRST_ID]);
    expect(prepared.session?.conversationState).toBe('confirmed');
    expect(prepared.invocation.args.slice(-2)).toEqual(['--resume', FIRST_ID]);
  });

  it('starts a new conversation when a confirmed transcript has been removed', () => {
    const fixture = terminalFixture();
    const confirmed = { ...PENDING, conversationState: 'confirmed' as const };
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: confirmed });
    expect(prepared.invocation.args).toContain('--session-id');
    expect(prepared.invocation.args).not.toContain(FIRST_ID);
    expect(prepared.session?.conversationState).toBe('pending');
  });

  it('chooses a new ID when a failed launch left an unused transcript', () => {
    const fixture = terminalFixture({ probeCode: 3 });
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: PENDING });
    expect(prepared.invocation.args).toContain('--session-id');
    expect(prepared.invocation.args).not.toContain(FIRST_ID);
    expect(prepared.session?.conversationState).toBe('pending');
  });

  it('reattaches to a live dtach process before checking conversation history', () => {
    const fixture = terminalFixture({ live: true, probeCode: 2 });
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: PENDING });
    expect(prepared.invocation.args.slice(WRAPPER_WORDS, WRAPPER_WORDS + 2)).toEqual([
      'dtach',
      '-a',
    ]);
    expect(prepared.session).toBeUndefined();
    expect(fixture.probes).toEqual([]);
  });

  it('reattaches if another process binds the socket during the transcript check', () => {
    const fixture = terminalFixture({ liveAfterProbe: true, probeCode: 3 });
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, previous: PENDING });
    expect(prepared.invocation.args.slice(WRAPPER_WORDS, WRAPPER_WORDS + 2)).toEqual([
      'dtach',
      '-a',
    ]);
    expect(prepared.session).toBeUndefined();
    expect(fixture.probes).toEqual([FIRST_ID]);
  });

  it('preserves the session when the exact transcript cannot be checked', () => {
    const fixture = terminalFixture({ probeCode: 2 });
    expect(() => prepareTerminal(fixture.vm, { ...OPTIONS, previous: PENDING })).toThrow(
      'Could not confirm the saved conversation',
    );
  });

  it('replaces dtach exit messages with abx lines and keeps failures untouched', async () => {
    const prepared = prepareTerminal(terminalFixture().vm, { ...OPTIONS, previous: PENDING });
    expect(prepared.invocation.args.slice(0, WRAPPER_WORDS)).toEqual([
      GUEST_SESSION_PATH,
      'wrap',
      '/run/agent-box/agent/claude.sock',
      FAREWELL.ended,
      FAREWELL.detached,
      '--',
    ]);

    const directory = mkdtempSync(join(tmpdir(), 'abx-farewell-'));
    const live = join(directory, 'live.sock');
    const server = createServer().listen(live);
    await new Promise<void>((resolve) => {
      server.once('listening', () => {
        resolve();
      });
    });
    try {
      const erase = '\u001b[2A\r\u001b[2K';
      const gone = join(directory, 'gone.sock');
      const old = runWrappedSession(gone, 'true');
      expect([old.status, old.stdout]).toEqual([0, erase + 'ENDED\r\n\u001b[2K']);
      const saved = runWrappedSession(gone, 'touch', gone + '.ended');
      expect([saved.status, saved.stdout]).toEqual([0, '\u001b8\u001b[2A\r\u001b[JENDED\r\n']);
      expect(existsSync(gone + '.ended')).toBe(false);
      const kept = runWrappedSession(live, 'true');
      expect([kept.status, kept.stdout]).toEqual([0, erase + 'DETACHED\r\n\u001b[2K']);
      const failed = runWrappedSession(live, 'sh', '-c', 'echo dtach: broken; exit 1');
      expect([failed.status, failed.stdout]).toEqual([1, 'dtach: broken\n']);
    } finally {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('forwards Claude worktree and other arguments unchanged', () => {
    const command = ['--worktree', 'topic', '-dnetwork', '--', '--resume', 'two words', ''];
    const fixture = terminalFixture();
    const prepared = prepareTerminal(fixture.vm, { ...OPTIONS, command, previous: PENDING });
    expect(prepared.invocation.args.slice(-(command.length + 2))).toEqual([
      '--session-id',
      FIRST_ID,
      ...command,
    ]);
    expect(CLAUDE?.launch(command)).toEqual([
      'claude',
      '--dangerously-skip-permissions',
      ...command,
    ]);
  });
});

const terminalFixture = (
  options: { live?: boolean; liveAfterProbe?: boolean; probeCode?: number } = {},
) => {
  const probes: Array<string> = [];
  const vm: FakeVm = {
    exec: (args) => {
      if (args.includes('live-sockets')) {
        const live = options.live || (options.liveAfterProbe && probes.length !== 0);
        return result(live ? 0 : 1);
      }

      if (args.includes('claude-probe')) {
        const payload = decodeJson(args.at(-1) ?? '{}');
        const id = isRecord(payload) && typeof payload.id === 'string' ? payload.id : '';
        probes.push(id);
        return result(options.probeCode ?? 1);
      }

      return result(0);
    },
    invocation: (args) => ({ binary: '/usr/bin/smolvm', args: [...args], env: {} }),
    start: unused,
    stop: unused,
    copyTo: unused,
    copyFrom: unused,
    refreshCredential: unused,
    removeCredential: unused,
  };
  return { vm, probes };
};

const runWrappedSession = (path: string, ...dtach: Array<string>) =>
  runGuestCommand(sessionWrapCommand(path, 'ENDED', 'DETACHED', dtach));

const result = (code: number) => {
  return { code, stdout: '', stderr: '' };
};

const unused = (): never => {
  throw new Error('Unexpected fixture operation');
};
