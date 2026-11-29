/**
 * The directory every box mounts its workspace at.
 */
export const GUEST_WORK_DIR = '/work';

/**
 * The numeric user ID of the unprivileged account that runs agents and shells.
 */
export const GUEST_AGENT_UID = '1000';

/**
 * The `uid:gid` of the unprivileged guest account, as passed to exec.
 */
export const GUEST_AGENT_USER = `${GUEST_AGENT_UID}:${GUEST_AGENT_UID}`;

/**
 * The `uid:gid` of the guest superuser, as passed to exec.
 */
export const GUEST_ROOT_USER = '0:0';

/**
 * The home directory of the guest superuser.
 */
export const GUEST_ROOT_HOME = '/root';

/**
 * The guest mountpoint of a box's host-backed transcript share. Its root-owned parent keeps the
 * agent account from replacing the mountpoint.
 */
export const GUEST_TRANSCRIPTS_DIR = '/abx/transcripts';
