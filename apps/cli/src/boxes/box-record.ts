import type { AgentSelection } from '@agent-box/auth';
import type { MachineBinding } from '@agent-box/smolvm';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { selectedMode, validateProfileName } from '@agent-box/auth';
import { networkPolicy } from '@agent-box/network';
import { escapeOutput } from '@agent-box/smolvm';
import { isAbsolute, normalize } from 'node:path';

import type { Session } from '../sessions/session.types.ts';
import type { Box, WorkspaceId } from './state.ts';

import { getAgent } from '../agents.ts';
import { isUuid } from '../workspaces/identity.ts';
import { validateBoxName } from './names.ts';

/**
 * Matches lowercase full SHA-1 (40 hex) or SHA-256 (64 hex) Git commit hashes.
 */
const COMMIT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/**
 * Matches lowercase canonical UUID strings used for box and workspace identifiers.
 */
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/**
 * On-disk `box.json` schema version required when decoding persisted box records.
 */
export const STATE_VERSION = 2;

/**
 * Error label reported when a stored authentication selection entry is malformed.
 */
const AUTH_SELECTION = 'authentication selection';

/**
 * Error label reported when a stored credential binding entry is malformed.
 */
const CREDENTIAL_BINDING = 'credential binding';

/**
 * Error label reported when a stored terminal session entry is malformed.
 */
const TERMINAL_SESSION = 'terminal session';

/**
 * Error label reported when a stored string array field is missing or contains non-strings.
 */
const STRING_LIST = 'string list';

/**
 * Optional authentication and revocation fields decoded from a persisted box record.
 */
type BoxAuthState = Pick<Box, 'loginProfile' | 'revoking' | 'auth'>;

/**
 * Unvalidated authentication-related fields extracted from a decoded `box.json` object.
 */
type RawBoxAuth = {
  /**
   * Raw `loginProfile` value from JSON.
   */
  loginProfile: unknown;

  /**
   * Raw `revoking` agent ID from JSON.
   */
  revoking: unknown;

  /**
   * Raw `auth` selections array from JSON.
   */
  auth: unknown;

  /**
   * Raw `agents` array from JSON used to validate selection membership.
   */
  agents: unknown;
};

/**
 * Parses raw `box.json` text and validates it into a `Box` record. Throws an invalid-state error
 * when the JSON is malformed or any field fails schema validation.
 */
export const decodeBoxJson = (text: string): Box => {
  let value: unknown;
  try {
    value = decodeJson(text);
  } catch {
    throw invalidState('box state JSON');
  }

  return decodeBox(value);
};

/**
 * Validates a parsed JSON value into a version-2 `Box` record with canonical field ordering. Throws
 * an invalid-state error if any required or optional field is malformed.
 */
const decodeBox = (value: unknown): Box => {
  if (!isRecord(value) || value.version !== STATE_VERSION) {
    throw invalidState('box state version');
  }

  const { id, workspaceId, name, base, template, network, agents, bindings, ready, sessions } =
    value;
  if (typeof id !== 'string' || typeof workspaceId !== 'string' || typeof name !== 'string') {
    throw invalidState('box identity');
  }

  if (typeof template !== 'string') {
    throw invalidBaseOrTemplate();
  }

  if (!Array.isArray(bindings) || typeof ready !== 'boolean') {
    throw invalidState('credentials or readiness');
  }

  if (!isRecord(network) || (network.mode !== 'off' && network.mode !== 'restricted')) {
    throw invalidState('network mode');
  }

  if (!Array.isArray(sessions)) {
    throw invalidState('terminal sessions');
  }

  const parsedWorkspaceId = parseWorkspaceId(workspaceId);
  const auth = decodeAuthState({
    loginProfile: value.loginProfile,
    revoking: value.revoking,
    auth: value.auth,
    agents: value.agents,
  });
  // One literal in the declared key order keeps the serialized state identical on every runtime.
  return {
    version: STATE_VERSION,
    id: parseId(id),
    workspaceId: parsedWorkspaceId,
    name: validateBoxName(name),
    workspacePath: decodeWorkspacePath(value.workspacePath),
    base: decodeBase(base),
    landed: decodeLanded(value.landed),
    template,
    network: networkPolicy(network.mode, readStringList(network.hosts)),
    agents: readStringList(agents),
    bindings: bindings.map(decodeBinding),
    auth: auth.auth,
    loginProfile: auth.loginProfile,
    connectors: decodeConnectors(value.connectors, readStringList(agents)),
    revoking: auth.revoking,
    ready,
    sessions: sessions.map(decodeSession),
    transcripts: decodeTranscripts(value.transcripts),
  };
};

/**
 * Validates that a persisted transcript path is an absolute, normalized path string.
 */
const decodeTranscripts = (value: unknown): string => {
  if (typeof value !== 'string' || !isAbsolute(value) || normalize(value) !== value) {
    throw invalidState('transcript directory');
  }

  return value;
};

/**
 * Accepts a Git base commit or null. Whether a box needs one depends on its workspace's kind, which
 * the box opener checks.
 */
export const decodeBase = (base: unknown): string | null => {
  if (base === null || (typeof base === 'string' && COMMIT_PATTERN.test(base))) {
    return base;
  }

  throw invalidBaseOrTemplate();
};

/**
 * Validates that a persisted workspace path is an absolute path string.
 */
const decodeWorkspacePath = (value: unknown): string => {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw invalidState('workspace path');
  }

  return value;
};

/**
 * Validates an optional landed Git commit hash, returning `undefined` when absent.
 */
const decodeLanded = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string' || !COMMIT_PATTERN.test(value)) {
    throw invalidState('landed commit');
  }

  return value;
};

/**
 * Builds the invalid-state error for a malformed base commit hash or template name.
 */
const invalidBaseOrTemplate = (): Error => invalidState('base commit or template');

/**
 * Decodes optional `loginProfile`, `revoking`, and `auth` fields from a persisted box record.
 */
const decodeAuthState = (value: RawBoxAuth): BoxAuthState => {
  const auth: BoxAuthState = {};
  if (value.loginProfile !== undefined) {
    auth.loginProfile = decodeProfileName(value.loginProfile);
  }

  if (value.revoking !== undefined) {
    auth.revoking = revokingAgent(value.revoking);
  }

  if (value.auth !== undefined) {
    auth.auth = decodeSelections(value.auth, readStringList(value.agents));
  }

  return auth;
};

/**
 * Validates a pending credential revocation agent ID against the registered agent catalog.
 */
const revokingAgent = (value: unknown): string => {
  if (typeof value !== 'string' || !getAgent(value)) {
    throw invalidState('pending credential revocation');
  }

  return value;
};

/**
 * Validates persisted per-agent authentication selections, ensuring each agent is unique, granted
 * to the box, and configured with a supported mode.
 */
const decodeSelections = (value: unknown, allowed: Array<string>): Array<AgentSelection> => {
  if (!Array.isArray(value)) {
    throw invalidState('authentication selections');
  }

  const result: Array<AgentSelection> = [];
  const entries: Array<unknown> = value;
  for (const entry of entries) {
    if (!isRecord(entry)) {
      throw invalidState(AUTH_SELECTION);
    }

    const { agent: name, provider, mode, from } = entry;
    const hasTarget = typeof name === 'string' && typeof provider === 'string';
    const hasModeAndSource = typeof mode === 'string' && typeof from === 'string';
    if (!hasTarget || !hasModeAndSource) {
      throw invalidState(AUTH_SELECTION);
    }

    const agent = getAgent(name);
    if (
      !agent ||
      !allowed.includes(agent.id) ||
      result.some((selection) => selection.agent === agent.id)
    ) {
      throw invalidState('selected agent');
    }

    const selection = {
      agent: agent.id,
      mode,
      provider,
      from,
    };
    selectedMode(selection, agent);
    result.push(selection);
  }

  return result;
};

/**
 * Decodes the optional list of agents with account connectors turned on. Each must be a granted
 * agent that offers connectors, listed once. An absent or empty list means none.
 */
const decodeConnectors = (value: unknown, granted: Array<string>): Array<string> | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const names = readStringList(value);
  for (const [index, name] of names.entries()) {
    const known = getAgent(name)?.connectors !== undefined && granted.includes(name);
    if (!known || names.indexOf(name) !== index) {
      throw invalidState('account connectors');
    }
  }

  return names.length > 0 ? names : undefined;
};

/**
 * Validates a single persisted machine credential binding (`name`, `env`, `host`).
 */
const decodeBinding = (value: unknown): MachineBinding => {
  if (!isRecord(value)) {
    throw invalidState(CREDENTIAL_BINDING);
  }

  const { name, env, host } = value;
  if (typeof name !== 'string' || typeof env !== 'string' || typeof host !== 'string') {
    throw invalidState(CREDENTIAL_BINDING);
  }

  return { name, env, host };
};

/**
 * Validates a single persisted terminal session record, defaulting missing `conversationState` to
 * `'pending'`.
 */
const decodeSession = (value: unknown): Session => {
  if (!isRecord(value)) {
    throw invalidState(TERMINAL_SESSION);
  }

  const { name, program, term, conversation, conversationState } = value;
  if (typeof name !== 'string' || typeof program !== 'string' || typeof term !== 'string') {
    throw invalidState(TERMINAL_SESSION);
  }

  if (!isUuid(conversation)) {
    throw invalidState('conversation identifier');
  }

  if (
    conversationState !== undefined &&
    conversationState !== 'pending' &&
    conversationState !== 'confirmed'
  ) {
    throw invalidState('conversation state');
  }

  return {
    name: validateBoxName(name),
    program,
    term,
    conversation,
    conversationState: conversationState ?? 'pending',
  };
};

/**
 * Validates that an unknown JSON value is an array containing only strings.
 */
const readStringList = (value: unknown): Array<string> => {
  if (!Array.isArray(value)) {
    throw invalidState(STRING_LIST);
  }

  const list: Array<string> = [];
  const raw: Array<unknown> = value;
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw invalidState(STRING_LIST);
    }

    list.push(item);
  }

  return list;
};

/**
 * Validates that a box ID string matches the canonical lowercase UUID format.
 */
export const parseId = (value: string): string => {
  if (!UUID_PATTERN.test(value)) {
    throw invalidState('identifier');
  }

  return value;
};

/**
 * Validates that a workspace ID string matches the canonical lowercase UUID format.
 */
export const parseWorkspaceId = (value: string): WorkspaceId => {
  if (!UUID_PATTERN.test(value)) {
    throw invalidState('identifier');
  }

  return value;
};

/**
 * Constructs a standardized on-disk corruption error that reassures the caller no VM disk was lost.
 */
export const invalidState = (part: string): Error => {
  return new Error(`Invalid ${escapeOutput(part)} on disk. The machine disk was preserved.`);
};

/**
 * Validates a persisted guest login profile name string.
 */
const decodeProfileName = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw invalidState('guest login profile name');
  }

  return validateProfileName(value);
};
