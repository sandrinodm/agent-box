import type { AgentAdapter } from '@agent-box/agent-api';

import { AGENT_NAMES, getAgent } from '../../agents.ts';
import { didYouMean } from '../suggest.ts';
import { UsageError } from '../usage-error.ts';

/**
 * Reserved subject name for GitHub repository authentication mappings.
 */
const GITHUB = 'github';

/**
 * A validated subject for authentication commands.
 */
export type AuthSubject = AgentAdapter | 'github';

/**
 * Resolves an agent or `github` before opening auth state. Throws a usage error naming the value
 * and the known subjects.
 */
export const resolveAuthSubject = (name: string): AuthSubject => {
  if (name === GITHUB) {
    return name;
  }

  return getAgent(name) ?? unknownSubject(name, [...AGENT_NAMES, GITHUB]);
};

/**
 * Resolves an agent name for subcommands that do not apply to GitHub.
 */
export const resolveAuthAgent = (name: string, command: string): AgentAdapter => {
  if (name === GITHUB) {
    throw new UsageError(`abx auth ${command} does not apply to github.`);
  }

  return getAgent(name) ?? unknownSubject(name, AGENT_NAMES);
};

/**
 * Throws a `UsageError` naming the rejected subject, an optional close match, and every valid
 * choice.
 */
function unknownSubject(name: string, known: ReadonlyArray<string>): never {
  throw new UsageError(
    `Unknown auth subject ${JSON.stringify(name)}.` +
      didYouMean(name, known) +
      ` Choose ${known.join(', ')}.`,
  );
}
