import type { AgentName } from '@agent-box/agent-api';

/**
 * Authentication failures a caller can explain further:
 *
 * - `auth-unavailable`: the agent's selected mode is unsupported or lacks verification evidence.
 *   `agent` names the adapter.
 * - `invalid-access`: an access choice was not one of masked, global or local.
 */
export type AuthErrorCode = 'auth-unavailable' | 'invalid-access';

/**
 * An authentication selection failure with a stable code. The message describes what happened and
 * never names a command or flag; callers add their own remediation.
 */
export class AuthError extends Error {
  /**
   * Stable machine-readable failure category that callers map to exit codes and remediation hints.
   */
  readonly code: AuthErrorCode;

  /**
   * Adapter identifier when the failure applies to a specific agent selection, or `undefined` for
   * agent-independent errors such as an invalid access level.
   */
  readonly agent: AgentName | undefined;

  constructor(code: AuthErrorCode, message: string, agent?: AgentName) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.agent = agent;
  }
}
