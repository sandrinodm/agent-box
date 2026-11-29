import type { AuthProbe } from '@agent-box/agent-api';

import {
  AUTH_PROBE_PROMPT,
  isAuthProbeReply,
  isRecord,
  parseJsonLines,
} from '@agent-box/agent-api';

/**
 * Returns true when the Codex JSON event stream contains both an expected assistant reply and a
 * `turn.completed` event, with no `turn.failed` or `error` events.
 */
const success = (output: string): boolean => {
  let matched = false;
  let finished = false;
  // Codex can interleave plain log lines with its JSON events, so those lines are skipped.
  for (const event of parseJsonLines(output, 'skip') ?? []) {
    if (!isRecord(event)) {
      continue;
    }

    if (event.type === 'turn.failed' || event.type === 'error') {
      return false;
    }

    if (event.type === 'turn.completed') {
      finished = true;
    }

    if (event.type === 'item.completed' && isExpectedMessage(event.item)) {
      matched = true;
    }
  }

  return matched && finished;
};

/**
 * Checks whether a completed stream item is an `agent_message` whose text matches the probe reply.
 */
const isExpectedMessage = (item: unknown): boolean => {
  return isRecord(item) && item.type === 'agent_message' && isAuthProbeReply(item.text);
};

/**
 * Runs one ephemeral HTTP Responses turn and requires a completed assistant message and turn.
 */
export const codexAuthProbe: AuthProbe = {
  /**
   * Ephemeral, tool-free `codex exec` invocation that streams JSON events for the probe prompt.
   */
  args: [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--json',
    '-c',
    'features.shell_tool=false',
    '-c',
    'web_search="disabled"',
    '--',
    AUTH_PROBE_PROMPT,
  ],

  /**
   * Verifies the event stream produced a matching assistant message and completed without errors.
   */
  success,
};
