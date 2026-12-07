import { constants } from 'node:fs';

/**
 * The Linux group mode bits also represent the POSIX ACL mask when present. Reject its write bit
 * because it permits write access for named users and groups as well as the owning group.
 */
export function hasOtherWriters(mode: number): boolean {
  return (mode & (constants.S_IWGRP | constants.S_IWOTH)) !== 0;
}

/**
 * Mode bits removed from new files and directories so state passes {@link hasOtherWriters}.
 */
const OTHER_WRITERS = constants.S_IWGRP | constants.S_IWOTH;

/**
 * Add group and other write to the process umask, keeping any stricter bits the user already set.
 * Child processes such as smolvm inherit it, so the state they create (for example a machine's run
 * directory) is not group-writable under the common `0002` umask and passes the state checks.
 */
export function restrictOtherWriters(): void {
  // Setting returns the previous mask; reading with no argument is deprecated.
  const previous = process.umask(OTHER_WRITERS);
  process.umask(previous | OTHER_WRITERS);
}
