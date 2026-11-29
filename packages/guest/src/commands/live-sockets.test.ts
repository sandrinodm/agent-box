import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { parseListeningSockets, queryLiveSockets } from './live-sockets.ts';

const SAMPLE_PROC_NET_UNIX = [
  'Num       RefCount Protocol Flags    Type St Inode Path',
  '0000000000000000: 00000002 00000000 00010000 0001 01 10001 /run/agent-box/agent/main.sock',
  '0000000000000001: 00000003 00000000 00000000 0001 03 10002 /run/agent-box/agent/connected.sock',
  '0000000000000002: 00000002 00000000 00010000 0001 01 10003 /run/agent-box/root/admin.sock',
  '0000000000000003: 00000002 00000000 00010000 0001 01 10004 /var/run/dbus/system_bus_socket',
  '0000000000000004: 00000002 00000000 00010000 0001 01 10005',
].join('\n');

let workDir: string;
let procFile: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'abx-live-sockets-'));
  procFile = join(workDir, 'unix');
  writeFileSync(procFile, `${SAMPLE_PROC_NET_UNIX}\n`);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
});

describe('parseListeningSockets', () => {
  it('returns only listening sockets matching the requested prefix', () => {
    expect(parseListeningSockets(SAMPLE_PROC_NET_UNIX, '/run/agent-box/')).toEqual([
      '/run/agent-box/agent/main.sock',
      '/run/agent-box/root/admin.sock',
    ]);
  });
});

describe('queryLiveSockets', () => {
  it('returns 0 when exactPath is listening and 1 when it is absent or not listening', () => {
    expect(
      queryLiveSockets(
        { prefix: '/run/agent-box/', exactPath: '/run/agent-box/agent/main.sock' },
        procFile,
      ),
    ).toBe(0);
    expect(
      queryLiveSockets(
        { prefix: '/run/agent-box/', exactPath: '/run/agent-box/agent/connected.sock' },
        procFile,
      ),
    ).toBe(1);
    expect(
      queryLiveSockets(
        { prefix: '/run/agent-box/', exactPath: '/run/agent-box/agent/missing.sock' },
        procFile,
      ),
    ).toBe(1);
  });

  it('writes all matching sockets to stdout when exactPath is omitted', () => {
    const chunks: Array<string> = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    const status = queryLiveSockets({ prefix: '/run/agent-box/' }, procFile);
    expect(status).toBe(0);
    expect(chunks.join('')).toBe(
      '/run/agent-box/agent/main.sock\n/run/agent-box/root/admin.sock\n',
    );
  });
});
