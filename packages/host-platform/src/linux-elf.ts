import { closeSync, openSync, readSync } from 'node:fs';

import type { HostTarget } from './index.ts';

import { checkLinuxSystemPath } from './trusted-executable.ts';

/**
 * ELF64 program header table and entry sizes are defined by the System V ABI.
 */
const ELF_HEADER = 64;

/**
 * Each ELF64 program table entry occupies 56 bytes.
 */
const PROGRAM_HEADER = 56;

/**
 * Limit the program table to 56 KiB.
 */
const MAX_HEADERS = 1024;

/**
 * Program segment containing the kernel interpreter path.
 */
const PT_INTERP = 3;

/**
 * Validate a native Linux ELF and the complete path of its distribution interpreter.
 */
export function checkLinuxElf(path: string, target: HostTarget, uid: number): void {
  const fd = openSync(path, 'r');
  try {
    checkHeaders(fd, path, target, uid);
  } finally {
    closeSync(fd);
  }
}

/**
 * Inspect the interpreter selected by the kernel. Static clients have no PT_INTERP.
 */
function checkHeaders(fd: number, path: string, target: HostTarget, uid: number): void {
  const header = readBytes(fd, ELF_HEADER, 0);
  if (header.length !== ELF_HEADER || header.toString('hex', 0, 7) !== '7f454c46020101') {
    throw unsafeElf(path);
  }

  // e_machine must identify the admitted native target even on hosts with binfmt handlers.
  const machine = header.readUInt16LE(18);
  if (
    !((machine === 183 && target.arch === 'arm64') || (machine === 62 && target.arch === 'x64'))
  ) {
    throw unsafeElf(path);
  }

  const offset = header.readUInt32LE(32);
  const count = header.readUInt16LE(56);
  if (
    header.readUInt32LE(36) !== 0 ||
    header.readUInt16LE(54) !== PROGRAM_HEADER ||
    count === 0 ||
    count > MAX_HEADERS
  ) {
    throw unsafeElf(path);
  }

  const table = readBytes(fd, count * PROGRAM_HEADER, offset);
  if (table.length !== count * PROGRAM_HEADER) {
    throw unsafeElf(path);
  }

  for (let index = 0; index < table.length; index += PROGRAM_HEADER) {
    if (table.readUInt32LE(index) === PT_INTERP) {
      const loader = readLoader(
        fd,
        table.subarray(index, index + PROGRAM_HEADER),
        path,
        target.arch,
      );
      checkLinuxSystemPath(loader, target, uid);
    }
  }
}

/**
 * Refuse oversized offsets, malformed paths and non-distribution interpreters.
 */
function readLoader(fd: number, entry: Buffer, path: string, arch: HostTarget['arch']): string {
  const size = entry.readUInt32LE(32);
  if (size < 2 || size > 256 || entry.readUInt32LE(36) !== 0 || entry.readUInt32LE(12) !== 0) {
    throw unsafeElf(path);
  }

  const loader = readBytes(fd, size, entry.readUInt32LE(8));
  if (loader.length !== size || loader[size - 1] !== 0) {
    throw unsafeElf(path);
  }

  const interpreter = loader.toString('utf8', 0, size - 1);
  const expected = arch === 'arm64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2';
  if (interpreter !== expected) {
    throw unsafeElf(interpreter);
  }

  return interpreter;
}

/**
 * Return only bytes actually read, keeping inspection independent of executable size.
 */
function readBytes(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.alloc(length);
  const count = readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, count);
}

/**
 * Identify an invalid native executable without exposing its content.
 */
function unsafeElf(path: string): Error {
  return new Error(`Unsafe Linux executable: ${path}`);
}
