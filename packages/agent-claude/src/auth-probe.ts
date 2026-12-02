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
 * Flags shared by both probes, pinned to what Claude Code 2.1.334 accepts. They bound the turn to
 * one tool-free reply and keep user settings, MCP servers and session files out of it.
 */
const PROBE_ARGS = [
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
];

/**
 * Bounds the reply and skips telemetry. The adapter environment already disables auto-updates.
 */
const PROBE_ENVIRONMENT = {
  /**
   * Skips telemetry and other requests outside the model turn.
   */
  DISABLE_NONESSENTIAL_TRAFFIC: '1',

  /**
   * Caps the reply, which only needs to echo the expected text.
   */
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128',
};

/**
 * Streams one tool-free Sonnet 5.5 turn without user settings, MCP servers or session persistence,
 * and requires streamed events followed by a successful result with the expected reply. `--bare`
 * keeps the API-key turn free of any login, so only `ANTHROPIC_API_KEY` can authenticate it.
 */
export const claudeAuthProbe: AuthProbe = {
  /**
   * The flags are pinned to what Claude Code 2.1.334 accepts; change them with the pinned version.
   */
  args: ['--bare', ...PROBE_ARGS],

  /**
   * Bounds the reply and skips telemetry.
   */
  environment: PROBE_ENVIRONMENT,

  /**
   * Decides from untrusted guest output whether the turn streamed and returned the expected reply.
   */
  success,
};

/**
 * The same turn for `CLAUDE_CODE_OAUTH_TOKEN`. Claude Code ignores that variable under `--bare`, so
 * this probe leaves it out and relies on the shared flags to keep settings and MCP servers away.
 */
export const claudeOAuthProbe: AuthProbe = {
  /**
   * The shared flags without `--bare`.
   */
  args: PROBE_ARGS,

  /**
   * Bounds the reply and skips telemetry.
   */
  environment: PROBE_ENVIRONMENT,

  /**
   * Applies the same streamed-reply check as the API-key probe.
   */
  success,
};
