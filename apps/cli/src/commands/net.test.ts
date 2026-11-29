import { decodeJson } from '@agent-box/agent-api';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { CommandContext } from './command.ts';

import { storeBox } from '../boxes/state.fixture.ts';
import { makeBackend, makeBox, statusFor } from '../boxes/stop.fixture.ts';
import { LOCK } from '../lock.fixture.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { parseArgs } from './flags.ts';
import { netCommand } from './net.ts';

describe('netCommand --json', () => {
  it('prints the verified policy of a scratch box as JSON', () => {
    const home = mkdtempSync(join(tmpdir(), 'abx-net-home-'));
    const directory = mkdtempSync(join(tmpdir(), 'abx-net-cwd-'));
    const original = process.cwd();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      const repo = registerWorkspace(home, directory);
      const box = storeBox(home, {
        ...makeBox('offline'),
        workspaceId: repo,
        base: null,
        ready: true,
      });
      const backend = makeBackend([statusFor(box)], []);
      const context: CommandContext = {
        scratch: true,
        commands: [],
        lock: LOCK,
        dispatch: () => 0,
        openHost: () => ({ home, backend, lock: LOCK }),
        replace: () => 0,
      };
      const args = parseArgs(['offline', '--json'], { command: 'net', flags: netCommand.flags });
      expect(netCommand.run(args, context)).toBe(0);
      expect(decodeJson(String(log.mock.calls[0]?.[0]))).toEqual({
        box: 'offline',
        mode: 'off',
        hosts: [],
      });
    } finally {
      log.mockRestore();
      process.chdir(original);
      rmSync(home, { recursive: true, force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
