import type { GuestProfile } from '@agent-box/agent-api';

import { guestCommand } from '@agent-box/guest';

/**
 * One transfer of a designated guest login file.
 */
export type GuestFileTransfer = {
  /**
   * Whether to read the grant to stdout or write the grant from stdin.
   */
  action: 'read' | 'write';

  /**
   * The guest user's home directory.
   */
  home: string;

  /**
   * The store directory below the home, the file name and the grant format.
   */
  file: GuestProfile;

  /**
   * The largest grant, in bytes, that may be read.
   */
  maxBytes: number;
};

/**
 * Builds the bounded guest CLI command for reading or writing one designated guest login file via
 * base64 stdio, failing with exit status 1 and no output on invalid or oversized grants.
 */
export const guestFileTransferCommand = (transfer: GuestFileTransfer): Array<string> => {
  const { action, home, file, maxBytes } = transfer;
  return guestCommand(
    'profile-transfer',
    {
      action,
      home,
      directory: file.directory,
      file: file.file,
      format: file.format,
      maxBytes,
    },
    { timeout: '10s' },
  );
};
