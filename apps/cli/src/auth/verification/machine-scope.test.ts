import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { machineScope } from './machine-scope.ts';

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs', { spy: true });

const UUID = '12345678-9ABC-DEF0-1234-56789ABCDEF0';
const MACHINE_ID = UUID.replaceAll('-', '').toLowerCase();
const PROPERTY = `      "IOPlatformUUID" = "${UUID}"`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('local machine identity for verification receipts', () => {
  it.each([
    [PROPERTY, true],
    [PROPERTY + '\n' + PROPERTY, false],
    [PROPERTY + '\n      "IOPlatformUUID" = "invalid"', false],
    ['      "IOPlatformUUID" = "00000000-0000-0000-0000-000000000000"', false],
    ['      "IOPlatformSerialNumber" = "other-property"', false],
  ] as const)('checks the platform UUID in registry response %#', (stdout, valid) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const run = vi.spyOn(childProcess, 'spawnSync').mockReturnValueOnce({
      pid: 1,
      output: [],
      stdout,
      stderr: '',
      status: 0,
      signal: null,
    });
    const digest = createHash('sha256')
      .update('abx-receipt-machine-v1\ndarwin\n' + MACHINE_ID)
      .digest('hex');
    expect(machineScope()).toBe(valid ? digest : undefined);
    expect(run).toHaveBeenCalledWith(
      '/usr/sbin/ioreg',
      ['-rd1', '-c', 'IOPlatformExpertDevice'],
      expect.objectContaining({ cwd: '/', env: {} }),
    );
  });

  it.each([
    { text: MACHINE_ID, uid: 0, mode: 0o444, valid: true },
    { text: MACHINE_ID.toUpperCase() + '\n', uid: 0, mode: 0o600, valid: true },
    { text: '0'.repeat(32), uid: 0, mode: 0o444, valid: false },
    { text: 'uninitialized\n', uid: 0, mode: 0o444, valid: false },
    { text: MACHINE_ID + '\nextra', uid: 0, mode: 0o444, valid: false },
    { text: MACHINE_ID, uid: 1500, mode: 0o444, valid: false },
    { text: MACHINE_ID, uid: 0, mode: 0o664, valid: false },
  ])(
    'checks Linux machine ID $text with owner $uid and mode $mode',
    ({ text, uid, mode, valid }) => {
      const directory = fs.mkdtempSync(join(tmpdir(), 'abx-machine-scope-'));
      const file = join(directory, 'machine-id');
      try {
        fs.writeFileSync(file, text);
        const etc = Object.assign(fs.statSync(directory), { uid: 0 });
        const info = Object.assign(fs.statSync(file), { uid, mode: fs.constants.S_IFREG | mode });
        const descriptor = fs.openSync(file, 'r');
        vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
        const parent = vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(etc);
        const open = vi.spyOn(fs, 'openSync').mockReturnValueOnce(descriptor);
        vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(info);
        const digest = createHash('sha256')
          .update('abx-receipt-machine-v1\nlinux\n' + MACHINE_ID)
          .digest('hex');
        expect(machineScope()).toBe(valid ? digest : undefined);
        expect(parent).toHaveBeenCalledWith('/etc');
        expect(open).toHaveBeenCalledWith(
          '/etc/machine-id',
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        );
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
