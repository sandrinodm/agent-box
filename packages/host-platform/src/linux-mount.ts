import { closeSync, constants, openSync, readFileSync } from 'node:fs';

/**
 * The kernel mount ID line inside a file descriptor's procfs record.
 */
const KERNEL_MOUNT_ID = /^mnt_id:\s*(\d+)$/mu;

/**
 * Identify the filesystem of an open file or directory by its kernel mount ID. Unlike the
 * ext-family statfs magic, mountinfo distinguishes ext4 from ext2 and ext3, including bind mounts.
 */
export function linuxMountType(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    return linuxDescriptorMountType(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Identify the mount of a caller-owned descriptor without reopening its path. Return `unknown` if
 * the mount ID is missing from the kernel tables and throw if they cannot be read.
 */
export function linuxDescriptorMountType(fd: number): string {
  const info = readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
  const id = KERNEL_MOUNT_ID.exec(info)?.[1];
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8');
  const mount = mounts.split('\n').find((line) => line.startsWith(id + ' '));
  return mount?.split(' - ')[1]?.split(' ')[0] || 'unknown';
}
