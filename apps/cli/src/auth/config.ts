import type { AgentName } from '@agent-box/agent-api';
import type { SecretReference, AgentSelection } from '@agent-box/auth';

import { decodeJson } from '@agent-box/agent-api';
import { parseSecretReference, selectedMode } from '@agent-box/auth';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Lock } from '../lock.ts';

import { getAgent } from '../agents.ts';
import { checkHome, configPath, lockPath, openHome } from '../home.ts';
import { withLock } from '../lock.ts';
import {
  GROUP_OR_OTHER_WRITE,
  isMissingFile,
  PRIVATE_DIRECTORY_MODE,
  readPrivateFile,
  writePrivateFile,
} from '../private-files.ts';

/**
 * Upper byte limit enforced when reading the user auth TOML file.
 */
const MAX_CONFIG_BYTES = 32 * 1024;

/**
 * Exact number of fields required in each `[auth.<agent>]` table (`provider`, `mode`, `from`).
 */
const AGENT_FIELD_COUNT = 3;

/**
 * Exact number of fields required in each `[github."owner/repo"]` table (`checkout`, `from`).
 */
const GITHUB_FIELD_COUNT = 2;

/**
 * Value of `connectors` in an `[agent.<agent>]` table that turns account connectors on. The only
 * other accepted value is `CONNECTORS_OFF`.
 */
const CONNECTORS_ON = 'on';

/**
 * Value of `connectors` that keeps account connectors off, the same as leaving the table out.
 */
const CONNECTORS_OFF = 'off';

/**
 * Matches an `[agent.<agent>]` TOML table header holding agent settings that are not credentials.
 */
const SETTINGS_TABLE = /^\[agent\.([a-z]+)\](?:\s+#.*)?$/u;

/**
 * Matches an `[auth.<agent>]` TOML table header with an optional trailing comment.
 */
const AGENT_TABLE = /^\[auth\.([a-z]+)\](?:\s+#.*)?$/u;

/**
 * Matches a `[github."owner/repo"]` TOML table header with an optional trailing comment.
 */
const GITHUB_TABLE = /^\[github\."([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)"\](?:\s+#.*)?$/u;

/**
 * Matches a `key = "json-escaped-value"` TOML field line with an optional trailing comment.
 */
const FIELD = /^([a-z]+)\s*=\s*("(?:[^"\\]|\\.)*")(?:\s*#.*)?$/u;

/**
 * Matches a GitHub repository slug in `owner/repo` form without whitespace or extra path segments.
 */
const REPO_NAME = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u;

/**
 * Matches ASCII control characters rejected in parsed config values and checkout paths.
 */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/**
 * User mapping of a local checkout to a per-repository, read-only GitHub credential.
 */
type GitHubAuthConfig = {
  /**
   * Lowercase `owner/repo` slug of the GitHub repository.
   */
  readonly repo: string;

  /**
   * Normalized absolute local directory path bound to this repository credential.
   */
  readonly checkout: string;

  /**
   * Secret reference URI describing where the GitHub token is loaded from.
   */
  readonly from: string;
};

/**
 * User auth configuration has no raw secrets or configurable binding hosts.
 */
export type AuthConfig = {
  /**
   * Configured agent authentication selections, each referencing an installed agent adapter.
   */
  readonly agents: Array<AgentSelection>;

  /**
   * Per-repository GitHub checkout credential mappings.
   */
  readonly github: Array<GitHubAuthConfig>;

  /**
   * Agents whose account connectors are turned on for new boxes. Only agents that offer connectors
   * appear here.
   */
  readonly connectors: Array<AgentName>;
};

/**
 * Intermediate TOML table accumulated while parsing the user auth configuration file.
 */
type ConfigTable = {
  /**
   * Discriminates between `[auth.<agent>]`, `[agent.<agent>]` and `[github."owner/repo"]` sections.
   */
  readonly kind: 'agent' | 'settings' | 'github';

  /**
   * Agent identifier for `agent` tables, or lowercased `owner/repo` for `github` tables.
   */
  readonly name: string;

  /**
   * Parsed string key/value pairs collected within this table; duplicate keys are rejected.
   */
  readonly fields: Map<string, string>;
};

/**
 * Loads the private user TOML file, refusing symlinks and nonregular files. The default path is in
 * the checked home, which this never creates.
 */
export const readAuthConfig = (path: string = configPath(checkHome())): AuthConfig => {
  if (!checkConfigDirectory(dirname(path))) {
    return { agents: [], github: [], connectors: [] };
  }

  const content = readConfigFile(path);
  return parseConfig(content);
};

/**
 * Serializes configuration changes under the home's config lock, opening the home first. The action
 * receives the opened home.
 */
export const withAuthConfigLock = (lock: Lock, action: (home: string) => void): void => {
  const home = openHome();
  withLock(lock, lockPath(home, 'config.lock'), () => {
    action(home);
  });
};

/**
 * Atomically saves reference metadata in a user-only file. The default path is in the opened home.
 */
export const writeAuthConfig = (
  config: AuthConfig,
  path: string = configPath(openHome()),
): void => {
  const content = formatConfig(config);
  parseConfig(content);

  const directory = dirname(path);
  prepareConfigDirectory(directory);

  writePrivateFile(path, content, { durable: false });
};

/**
 * Validates a selected GitHub repository and local checkout mapping.
 */
export const validateGitHubConfig = (entry: GitHubAuthConfig): SecretReference => {
  if (!REPO_NAME.test(entry.repo) || !cleanCheckout(entry.checkout)) {
    throw new Error('GitHub auth requires owner/repo and an explicit absolute checkout path.');
  }

  return parseSecretReference(entry.from);
};

/**
 * Ensures the parent directory of the auth config file exists with private permissions and valid
 * ownership.
 */
const prepareConfigDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (!checkConfigDirectory(directory)) {
    throw unreadableConfig();
  }
};

/**
 * Verifies with `lstatSync` that `path` is a real directory owned by the current user and not
 * writable by group or others. Returns `false` when the directory does not exist and throws on
 * unsafe permissions or non-directories.
 */
const checkConfigDirectory = (path: string): boolean => {
  try {
    const directory = lstatSync(path);
    if (!directory.isDirectory() || !privateOwner(directory.uid, directory.mode)) {
      throw unreadableConfig();
    }

    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }

    throw unreadableConfig();
  }
};

/**
 * Reads the auth TOML file through `readPrivateFile`, returning an empty string when the file is
 * absent.
 */
const readConfigFile = (path: string): string => {
  try {
    const content = readPrivateFile(path, {
      maxBytes: MAX_CONFIG_BYTES,
      forbiddenMode: GROUP_OR_OTHER_WRITE,
      singleLink: false,
    });
    return content ?? '';
  } catch {
    throw unreadableConfig();
  }
};

/**
 * Reports whether `uid` matches the current process user and `mode` has no group or other write
 * bits.
 */
const privateOwner = (uid: number, mode: number): boolean => {
  return uid === process.getuid?.() && (mode & GROUP_OR_OTHER_WRITE) === 0;
};

/**
 * Parses the restricted TOML subset used by user auth config, rejecting unknown tables, duplicate
 * keys and invalid entries.
 */
const parseConfig = (content: string): AuthConfig => {
  const config: AuthConfig = { agents: [], github: [], connectors: [] };
  const tables = new Set<string>();

  let table: ConfigTable | undefined;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }

    if (line.startsWith('[')) {
      if (table !== undefined) {
        addTable(config, table);
      }

      table = parseTable(line);
      const key = table.kind + ':' + table.name;
      if (tables.has(key)) {
        throw invalidConfig();
      }

      tables.add(key);
      continue;
    }

    if (table === undefined) {
      throw invalidConfig();
    }

    addField(table, line);
  }

  if (table !== undefined) {
    addTable(config, table);
  }

  return config;
};

/**
 * Parses a `[auth.<agent>]` or `[github."owner/repo"]` header line into an empty `ConfigTable`.
 */
const parseTable = (line: string): ConfigTable => {
  const agent = AGENT_TABLE.exec(line)?.[1];
  if (agent !== undefined && getAgent(agent) !== undefined) {
    return { kind: 'agent', name: agent, fields: new Map() };
  }

  const settings = SETTINGS_TABLE.exec(line)?.[1];
  if (settings !== undefined && getAgent(settings)?.connectors !== undefined) {
    return { kind: 'settings', name: settings, fields: new Map() };
  }

  const repo = GITHUB_TABLE.exec(line)?.[1];
  if (repo !== undefined) {
    return { kind: 'github', name: repo.toLowerCase(), fields: new Map() };
  }

  throw invalidConfig();
};

/**
 * Parses a single `key = "value"` line and inserts it into `table.fields`, rejecting duplicates and
 * control characters.
 */
const addField = (table: ConfigTable, line: string): void => {
  const match = FIELD.exec(line);
  const key = match?.[1];
  const quoted = match?.[2];
  if (key === undefined || quoted === undefined || table.fields.has(key)) {
    throw invalidConfig();
  }

  let value: unknown;
  try {
    value = decodeJson(quoted);
  } catch {
    throw invalidConfig();
  }

  if (typeof value !== 'string' || CONTROL_CHARACTER.test(value)) {
    throw invalidConfig();
  }

  table.fields.set(key, value);
};

/**
 * Validates a completed `ConfigTable` and appends it to `config.agents` or `config.github`.
 */
const addTable = (config: AuthConfig, table: ConfigTable): void => {
  if (table.kind === 'settings') {
    addSettingsTable(config, table);
    return;
  }

  const from = table.fields.get('from');
  if (from === undefined) {
    throw invalidConfig();
  }

  if (table.kind === 'github') {
    addGitHubTable(config, table, from);
    return;
  }

  addAgentTable(config, table, from);
};

/**
 * Validates an `[agent.<agent>]` table, whose only field is `connectors = "on"` or `"off"`, and
 * records the agent when connectors are on.
 */
const addSettingsTable = (config: AuthConfig, table: ConfigTable): void => {
  const connectors = table.fields.get('connectors');
  if (table.fields.size !== 1 || (connectors !== CONNECTORS_ON && connectors !== CONNECTORS_OFF)) {
    throw invalidConfig();
  }

  const agent = getAgent(table.name);
  if (agent === undefined) {
    throw invalidConfig();
  }

  if (connectors === CONNECTORS_ON) {
    config.connectors.push(agent.id);
  }
};

/**
 * Validates a `[github."owner/repo"]` table, rejecting extra fields or duplicate checkout paths,
 * and appends it.
 */
const addGitHubTable = (config: AuthConfig, table: ConfigTable, from: string): void => {
  const checkout = table.fields.get('checkout');
  if (checkout === undefined || table.fields.size !== GITHUB_FIELD_COUNT) {
    throw invalidConfig();
  }

  const entry = { repo: table.name, checkout, from };
  validateGitHubConfig(entry);
  if (config.github.some((previous) => previous.checkout === checkout)) {
    throw invalidConfig();
  }

  config.github.push(entry);
};

/**
 * Validates an `[auth.<agent>]` table against the installed adapter's supported auth modes and
 * appends it.
 */
const addAgentTable = (config: AuthConfig, table: ConfigTable, from: string): void => {
  if (table.fields.size !== AGENT_FIELD_COUNT) {
    throw invalidConfig();
  }

  const agent = getAgent(table.name);
  const provider = table.fields.get('provider');
  const mode = table.fields.get('mode');
  if (agent === undefined || provider === undefined || mode === undefined) {
    throw invalidConfig();
  }

  if (
    !agent.authModes.some((candidate) => candidate.provider === provider && candidate.mode === mode)
  ) {
    throw invalidConfig();
  }

  const entry = { agent: agent.id, provider, mode, from };
  selectedMode(entry, agent);
  config.agents.push(entry);
};

/**
 * Serializes `AuthConfig` back into the canonical TOML subset accepted by `parseConfig`.
 */
const formatConfig = (config: AuthConfig): string => {
  const lines: Array<string> = [];
  for (const entry of config.agents) {
    lines.push(
      `[auth.${entry.agent}]`,
      `provider = ${JSON.stringify(entry.provider)}`,
      `mode = ${JSON.stringify(entry.mode)}`,
      `from = ${JSON.stringify(entry.from)}`,
      '',
    );
  }

  for (const agent of config.connectors) {
    lines.push(`[agent.${agent}]`, `connectors = ${JSON.stringify(CONNECTORS_ON)}`, '');
  }

  for (const entry of config.github) {
    lines.push(
      `[github.${JSON.stringify(entry.repo)}]`,
      `checkout = ${JSON.stringify(entry.checkout)}`,
      `from = ${JSON.stringify(entry.from)}`,
      '',
    );
  }

  return lines.join('\n');
};

/**
 * Reports whether `path` is a normalized absolute POSIX path without `.` / `..` / empty segments or
 * control characters.
 */
const cleanCheckout = (path: string): boolean => {
  if (!path.startsWith('/') || CONTROL_CHARACTER.test(path)) {
    return false;
  }

  for (const part of path.slice(1).split('/')) {
    if (part === '.' || part === '..' || part === '') {
      return false;
    }
  }

  return true;
};

/**
 * Builds the error thrown when the auth config directory or file fails safety checks.
 */
const unreadableConfig = (): Error => {
  return new Error('Cannot safely read the user auth configuration.');
};

/**
 * Builds the error thrown when the auth config TOML fails syntax or semantic validation.
 */
const invalidConfig = (): Error => {
  return new Error('Invalid user auth configuration. Check the auth, agent and github tables.');
};
