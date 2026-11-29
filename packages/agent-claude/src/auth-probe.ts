import type { AuthProbe } from '@agent-box/agent-api';

import {
  AUTH_PROBE_PROMPT,
  isAuthProbeReply,
  isRecord,
  parseJsonLines,
} from '@agent-box/agent-api';

/**
 * Accepts only well-formed stream-json output whose final result carries the expected reply.
 * Anything undecodable, an error result or a result without streamed events is a failure.
 */
const success = (output: string): boolean => {
  const events = parseJsonLines(output);
  if (events === undefined) {
    return false;
  }

  let streamed = false;
  for (const event of events) {
    if (!isRecord(event)) {
      return false;
    }

    if (event.type === 'stream_event') {
      streamed = true;
    }

    if (event.type === 'result') {
      return (
        streamed &&
        event.subtype === 'success' &&
        event.is_error !== true &&
        isAuthProbeReply(event.result)
      );
    }
  }

  return false;
};

/**
 * Streams one tool-free Sonnet 5.5 turn without user settings, MCP servers or session persistence, and
 * requires streamed events followed by a successful result with the expected reply.
 */
export const claudeAuthProbe: AuthProbe = {
  /**
   * The flags are pinned to what Claude Code 2.1.332 accepts; change them with the pinned version.
   */
  args: [
    '--bare',
    '--print',
    '--verbose',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--model',
    'claude-sonnet-5-5',
    '--max-turns',
    '1',
    '--max-budget-usd',
    '0.05',
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--system-prompt',
    'Reply exactly with the requested text, without formatting.',
    '--',
    AUTH_PROBE_PROMPT,
  ],

  /**
   * Bounds the reply and skips telemetry. The adapter environment already disables auto-updates.
   */
  environment: {
    DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128',
  },

  /**
   * Decides from untrusted guest output whether the turn streamed and returned the expected reply.
   */
  success,
};
