import type { BufferedExecOptions, Vm } from '@agent-box/smolvm';

import { GUEST_HOME } from '@agent-box/agent-api';
import { escapeOutput } from '@agent-box/smolvm';

/**
 * Numeric root uid:gid passed to `vm.exec` for privileged image build commands.
 */
const ROOT_USER = '0:0';

/**
 * GNU timeout exit status when a command runs past its deadline.
 */
const GUEST_TIMEOUT_EXIT = 124;

/**
 * Minimal environment passed to unprivileged agent commands during image verification.
 */
const GUEST_ENV = {
  /**
   * Home directory for the unprivileged guest agent account.
   */
  HOME: GUEST_HOME,
};

/**
 * The account a guest command runs as: root, or the unprivileged agent account.
 */
export type GuestUser = 'root' | 'agent';

/**
 * Runs a guest command as root unless options name the agent user, and returns stdout. Throws with
 * escaped output on a guest command failure. For a GNU timeout-wrapped command, supply its guest
 * timeout in seconds and a longer host timeout in milliseconds to report either timeout safely.
 */
export const runGuest = (
  vm: Vm,
  args: Array<string>,
  action: string,
  options: {
    readonly user?: GuestUser;
    readonly deadline?: { readonly hostMs: number; readonly guestSeconds: number };
  } = {},
): string => {
  const { user = 'root', deadline } = options;
  const identity: BufferedExecOptions = user === 'root' ? { user: ROOT_USER } : { env: GUEST_ENV };
  const exec: BufferedExecOptions =
    deadline === undefined
      ? identity
      : { ...identity, host: { timeoutMs: deadline.hostMs, action } };
  const result = vm.exec(args, exec);
  if (deadline !== undefined && result.code === GUEST_TIMEOUT_EXIT) {
    throw new Error(
      `Could not ${action}. The guest installer timed out after ${deadline.guestSeconds} seconds.`,
    );
  }

  if (result.code !== 0) {
    const output = result.stderr.trim() || result.stdout.trim();
    if (deadline !== undefined) {
      const detail = output === '' ? '' : ' ' + escapeOutput(output);
      throw new Error(
        `Could not ${action}. The guest installer exited with status ${result.code}.${detail}`,
      );
    }

    throw new Error('Could not ' + action + '. ' + escapeOutput(output));
  }

  return result.stdout;
};
