import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { verifyGuestElf } from './elf.ts';

const ELF_SAMPLE_BYTES = 64;
const ELF_TYPE_EXEC = 2;
const ELF_TYPE_DYN = 3;
const ELF_TYPE_REL = 1;
const ELF_MACHINE_AMD64 = 62;
const ELF_MACHINE_ARM64 = 183;

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'abx-elf-test-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function writeElfFile(
  name: string,
  options: {
    readonly type?: number;
    readonly machine: number;
    readonly mode?: number;
    readonly elfClass?: number;
    readonly endian?: number;
    readonly version?: number;
  },
): string {
  const header = Buffer.alloc(ELF_SAMPLE_BYTES);
  header.set([
    0x7f,
    0x45,
    0x4c,
    0x46,
    options.elfClass ?? 2,
    options.endian ?? 1,
    options.version ?? 1,
  ]);
  header.writeUInt16LE(options.type ?? ELF_TYPE_DYN, 16);
  header.writeUInt16LE(options.machine, 18);
  const filePath = join(workDir, name);
  writeFileSync(filePath, header, { mode: options.mode ?? 0o755 });
  return filePath;
}

describe('verifyGuestElf', () => {
  it('accepts amd64 ET_DYN and ET_EXEC binaries', () => {
    const dynPath = writeElfFile('amd64-dyn', { machine: ELF_MACHINE_AMD64, type: ELF_TYPE_DYN });
    const execPath = writeElfFile('amd64-exec', {
      machine: ELF_MACHINE_AMD64,
      type: ELF_TYPE_EXEC,
    });
    expect(() => verifyGuestElf(dynPath, 'amd64')).not.toThrow();
    expect(() => verifyGuestElf(execPath, 'amd64')).not.toThrow();
  });

  it('accepts arm64 ET_DYN and ET_EXEC binaries', () => {
    const dynPath = writeElfFile('arm64-dyn', { machine: ELF_MACHINE_ARM64, type: ELF_TYPE_DYN });
    const execPath = writeElfFile('arm64-exec', {
      machine: ELF_MACHINE_ARM64,
      type: ELF_TYPE_EXEC,
    });
    expect(() => verifyGuestElf(dynPath, 'arm64')).not.toThrow();
    expect(() => verifyGuestElf(execPath, 'arm64')).not.toThrow();
  });

  it('rejects a mismatched architecture with the expected error message', () => {
    const amd64Path = writeElfFile('wrong-arch', { machine: ELF_MACHINE_AMD64 });
    expect(() => verifyGuestElf(amd64Path, 'arm64')).toThrow(
      `Unexpected ELF architecture for ${amd64Path} (expected arm64)`,
    );
  });

  it('rejects non-executable files', () => {
    const nonExecPath = writeElfFile('non-exec', { machine: ELF_MACHINE_AMD64, mode: 0o644 });
    chmodSync(nonExecPath, 0o644);
    expect(() => verifyGuestElf(nonExecPath, 'amd64')).toThrow(
      'Expected a regular executable file',
    );
  });

  it('rejects symlinks pointing to valid ELF binaries', () => {
    const targetPath = writeElfFile('real-bin', { machine: ELF_MACHINE_AMD64 });
    const linkPath = join(workDir, 'link-bin');
    symlinkSync(targetPath, linkPath);
    expect(() => verifyGuestElf(linkPath, 'amd64')).toThrow('Expected a regular executable file');
  });

  it('rejects relocatable ELF objects, non-ELF files, 32-bit ELF, big-endian ELF, and truncated headers', () => {
    const relPath = writeElfFile('reloc', { machine: ELF_MACHINE_AMD64, type: ELF_TYPE_REL });
    const elf32Path = writeElfFile('elf32', { machine: ELF_MACHINE_AMD64, elfClass: 1 });
    const bigEndianPath = writeElfFile('big-endian', { machine: ELF_MACHINE_AMD64, endian: 2 });
    const scriptPath = join(workDir, 'script');
    writeFileSync(scriptPath, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const shortPath = join(workDir, 'short');
    writeFileSync(shortPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });

    for (const candidate of [relPath, elf32Path, bigEndianPath, scriptPath, shortPath]) {
      expect(() => verifyGuestElf(candidate, 'amd64')).toThrow(
        `Unexpected ELF architecture for ${candidate} (expected amd64)`,
      );
    }
  });
});
