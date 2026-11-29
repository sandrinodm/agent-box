import { constants } from 'node:fs';

/**
 * The Linux group mode bits also represent the POSIX ACL mask when present. Reject its write bit
 * because it permits write access for named users and groups as well as the owning group.
 */
export function hasOtherWriters(mode: number): boolean {
  return (mode & (constants.S_IWGRP | constants.S_IWOTH)) !== 0;
}
