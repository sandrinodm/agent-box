import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import { writePrivateFile } from './private-files.ts';

vi.mock('node:fs', { spy: true });
const actual = await vi.importActual<typeof fs>('node:fs');

describe('durable private writes', () => {
  it.each(['file', 'directory'])('can retry after the %s fsync fails', (failure) => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'abx-durable-'));
    const record = join(directory, 'record');
    try {
      writePrivateFile(record, 'original', { durable: true });
      const calls: Array<string> = [];
      const mock = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        const kind = fs.fstatSync(fd).isDirectory() ? 'directory' : 'file';
        calls.push(kind);
        if (kind === failure) {
          throw new Error('fsync failed');
        }

        actual.fsyncSync(fd);
      });
      try {
        expect(() => writePrivateFile(record, 'next', { durable: true })).toThrow('fsync failed');
        expect(calls).toEqual(failure === 'file' ? ['file'] : ['file', 'directory']);
        expect(fs.readFileSync(record, 'utf8')).toBe(failure === 'file' ? 'original' : 'next');
      } finally {
        mock.mockRestore();
      }

      writePrivateFile(record, 'retried', { durable: true });
      expect(fs.readFileSync(record, 'utf8')).toBe('retried');
      expect(fs.statSync(record).mode & 0o7777).toBe(0o600);
      expect(fs.readdirSync(directory)).toEqual(['record']);
    } finally {
      fs.rmSync(directory, { recursive: true });
    }
  });
});
