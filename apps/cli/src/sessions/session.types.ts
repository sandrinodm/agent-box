/**
 * Recorded identity for a terminal session. Conversation IDs are allocated on the host.
 */
export type Session = {
  /**
   * Session identifier used as the basename of the guest `dtach` socket (`<name>.sock`).
   */
  name: string;

  /**
   * Agent ID or shell profile (`shell` or `root-shell`) that determines the socket owner directory.
   */
  program: string;

  /**
   * Resolved `TERM` value installed in the guest when the session started, reported on reattach if
   * it differs.
   */
  term: string;

  /**
   * Host-allocated UUID passed to the agent to start or resume a specific conversation.
   */
  conversation: string;

  /**
   * Tracks whether a transcript for `conversation` has been confirmed on disk or is still awaiting
   * creation.
   */
  conversationState: 'pending' | 'confirmed';
};
