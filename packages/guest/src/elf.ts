import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

import type { GuestArch } from './types.ts';

/**
 * Number of bytes read from the beginning of an ELF file to inspect `e_ident`, `e_type`, and
 * `e_machine`.
 */
const ELF_HEADER_BYTES = 20;

/**
 * Expected 7-byte ELF identification prefix: magic (`0x7f ELF`), 64-bit class (`2`), little-endian
 * encoding (`1`), and current ELF version (`1`).
 */
const ELF_IDENT_PREFIX = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);

/**
 * Byte offset of the 16-bit `e_type` field in an ELF64 header.
 */
const ELF_TYPE_OFFSET = 16;

/**
 * Byte offset of the 16-bit `e_machine` field in an ELF64 header.
 */
const ELF_MACHINE_OFFSET = 18;

/**
 * ELF `e_type` value for a position-dependent executable (`ET_EXEC`).
 */
const ELF_TYPE_EXEC = 2;

/**
 * ELF `e_type` value for a PIE executable or shared object (`ET_DYN`).
 */
const ELF_TYPE_DYN = 3;

/**
 * Bitmask checking whether any execute permission bit is set on a file mode.
 */
const EXECUTABLE_MODE_MASK = 0o111;

/**
 * Expected ELF `e_machine` value for each supported guest Linux CPU architecture.
 */
const ELF_MACHINE_BY_ARCH: Readonly<Record<GuestArch, number>> = {
  /**
   * AMD64 (`EM_X86_64`).
   */
  amd64: 62,

  /**
   * 64-bit ARM (`EM_AARCH64`).
   */
  arm64: 183,
};

/**
 * Verifies that `filePath` is a regular, non-symlink executable ELF64 little-endian binary whose
 * `e_type` is `ET_EXEC` or `ET_DYN` and whose `e_machine` matches `expectedArch`.
 *
 * Throws an `Error` if the file is missing, is a symlink, is not an executable regular file, or has
 * an unexpected ELF header or architecture.
 */
export function verifyGuestElf(filePath: string, expectedArch: GuestArch): void {
  const linkStat = lstatSync(filePath);
  if (
    linkStat.isSymbolicLink() ||
    !linkStat.isFile() ||
    (linkStat.mode & EXECUTABLE_MODE_MASK) === 0
  ) {
    throw new Error(`Expected a regular executable file at ${filePath}`);
  }

  const header = readElfHeader(filePath);
  if (!matchesExpectedElf(header, expectedArch)) {
    throw new Error(`Unexpected ELF architecture for ${filePath} (expected ${expectedArch})`);
  }
}

/**
 * Opens `filePath` without following symlinks, re-checks its file descriptor stat, and reads up to
 * `ELF_HEADER_BYTES` bytes from the start of the file.
 */
function readElfHeader(filePath: string): Buffer {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile() || (fileStat.mode & EXECUTABLE_MODE_MASK) === 0) {
      throw new Error(`Expected a regular executable file at ${filePath}`);
    }

    const buffer = Buffer.alloc(ELF_HEADER_BYTES);
    let offset = 0;
    while (offset < ELF_HEADER_BYTES) {
      const bytesRead = readSync(fd, buffer, offset, ELF_HEADER_BYTES - offset, null);
      if (bytesRead === 0) {
        return buffer.subarray(0, offset);
      }

      offset += bytesRead;
    }

    return buffer;
  } finally {
    closeSync(fd);
  }
}

/**
 * Returns whether `header` matches an ELF64 little-endian executable for `expectedArch`.
 */
function matchesExpectedElf(header: Buffer, expectedArch: GuestArch): boolean {
  if (header.length < ELF_HEADER_BYTES) {
    return false;
  }

  const ident = header.subarray(0, ELF_IDENT_PREFIX.length);
  if (!ident.equals(ELF_IDENT_PREFIX)) {
    return false;
  }

  const elfType = header.readUInt16LE(ELF_TYPE_OFFSET);
  if (elfType !== ELF_TYPE_EXEC && elfType !== ELF_TYPE_DYN) {
    return false;
  }

  const elfMachine = header.readUInt16LE(ELF_MACHINE_OFFSET);
  return elfMachine === ELF_MACHINE_BY_ARCH[expectedArch];
}
