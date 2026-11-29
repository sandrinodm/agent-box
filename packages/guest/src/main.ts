import type {
  AgentTranscriptLink,
  GuestCommandName,
  GuestProfileFormat,
  LiveSocketsPayload,
  MergeJsonPayload,
  VerifyEgressPayload,
} from './types.ts';

import { probeClaudeConversation } from './commands/claude-probe.ts';
import { installCodexAuth } from './commands/codex-auth.ts';
import { gitPack } from './commands/git-pack.ts';
import { gitSeed } from './commands/git-seed.ts';
import { installAgentInGuest } from './commands/install-agent.ts';
import { queryLiveSockets } from './commands/live-sockets.ts';
import { mergeJson } from './commands/merge-json.ts';
import { importOpenCodeAuth } from './commands/opencode-auth.ts';
import { runProfileTransfer } from './commands/profile-transfer.ts';
import { requireEnv } from './commands/require-env.ts';
import { linkTranscripts, writeClaudeRetention } from './commands/transcripts.ts';
import { verifyEgress } from './commands/verify-egress.ts';
import { verifyGuest } from './commands/verify-guest.ts';
import { decodeInstallAgent } from './decode-install-agent.ts';
import { isJsonObject, isRecord, oneOf, optStr, parseJson, str, strList } from './json.ts';
import { GUEST_ARCHES } from './types.ts';

/**
 * `process.argv` index holding the guest subcommand name.
 */
const COMMAND_ARG_INDEX = 2;

/**
 * `process.argv` index holding the JSON-encoded command payload.
 */
const PAYLOAD_ARG_INDEX = 3;

/**
 * Exit status returned by `claude-probe` when transcript inspection fails unexpectedly.
 */
const CLAUDE_PROBE_ERROR_EXIT = 2;

/**
 * Redacted stderr message emitted when `codex-auth` fails so no secret details leak.
 */
const CODEX_AUTH_ERROR_MESSAGE = 'Could not prepare the Codex guest login.\n';

/**
 * Build and verification commands whose error messages are safe to write to stderr.
 */
const VERBOSE_ERROR_COMMANDS: ReadonlySet<GuestCommandName> = new Set([
  'install-agent',
  'verify-guest',
]);

/**
 * Supported `abx-guest` subcommand names accepted on `process.argv[2]`.
 */
const COMMAND_NAMES: ReadonlyArray<GuestCommandName> = [
  'merge-json',
  'require-env',
  'codex-auth',
  'opencode-auth',
  'claude-probe',
  'profile-transfer',
  'install-agent',
  'verify-guest',
  'verify-egress',
  'git-seed',
  'git-pack',
  'link-transcripts',
  'claude-retention',
  'live-sockets',
];

/**
 * Mutable view of a readonly payload type used while assembling optional fields.
 */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Handler signature for one dispatched guest subcommand.
 */
type CommandHandler = (payload: unknown) => Promise<number | void> | number | void;

/**
 * Entrypoint that validates CLI arguments and starts the asynchronous guest command dispatcher.
 */
function runMain(): void {
  const command = parseCommandName(process.argv[COMMAND_ARG_INDEX]);
  const rawPayload = process.argv[PAYLOAD_ARG_INDEX];
  if (command === undefined || rawPayload === undefined) {
    process.exitCode = 1;
    return;
  }

  void executeCommand(command, rawPayload);
}

/**
 * Decodes the JSON payload, runs the matching guest subcommand, and maps failures to safe exit
 * codes and redacted stderr output without rejecting.
 */
async function executeCommand(command: GuestCommandName, rawPayload: string): Promise<void> {
  try {
    const payload = parseJson(rawPayload);
    const exitCode = await dispatch(command, payload);
    if (typeof exitCode === 'number') {
      process.exitCode = exitCode;
    }
  } catch (error) {
    handleCommandError(command, error);
  }
}

/**
 * Dispatches a validated `GuestCommandName` and decoded JSON payload to its command module.
 */
async function dispatch(command: GuestCommandName, payload: unknown): Promise<number | void> {
  const handlers: Readonly<Record<GuestCommandName, CommandHandler>> = {
    'merge-json': (raw) => mergeJson(decodeMergeJson(raw)),
    'require-env': (raw) => requireEnv({ name: str(raw, 'name') }),
    'codex-auth': runCodexAuth,
    'opencode-auth': runOpenCodeAuth,
    'claude-probe': (raw) =>
      probeClaudeConversation({ id: str(raw, 'id'), path: str(raw, 'path') }),
    'profile-transfer': runProfile,
    'install-agent': (raw) => installAgentInGuest(decodeInstallAgent(raw)),
    'verify-guest': runVerifyGuest,
    'verify-egress': (raw) => verifyEgress(decodeVerifyEgress(raw)),
    'git-seed': runGitSeed,
    'git-pack': (raw) =>
      gitPack({
        ref: str(raw, 'ref'),
        base: str(raw, 'base'),
        output: str(raw, 'output'),
        maxBytes: num(raw, 'maxBytes'),
      }),
    'link-transcripts': runLinkTranscripts,
    'claude-retention': (raw) =>
      writeClaudeRetention({
        settingsPath: str(raw, 'settingsPath'),
        cleanupPeriodDays: num(raw, 'cleanupPeriodDays'),
      }),
    'live-sockets': runLiveSockets,
  };
  return await handlers[command](payload);
}

/**
 * Applies per-command stderr redaction and exit-code policy when a guest subcommand throws.
 */
function handleCommandError(command: GuestCommandName, error: unknown): void {
  if (command === 'codex-auth') {
    process.stderr.write(CODEX_AUTH_ERROR_MESSAGE);
    process.exitCode = 1;
    return;
  }

  if (VERBOSE_ERROR_COMMANDS.has(command)) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return;
  }

  process.exitCode = command === 'claude-probe' ? CLAUDE_PROBE_ERROR_EXIT : 1;
}

/**
 * Narrows a raw CLI command argument to a known `GuestCommandName`.
 */
function parseCommandName(value: string | undefined): GuestCommandName | undefined {
  return COMMAND_NAMES.find((candidate) => candidate === value);
}

/**
 * Decodes and runs the `codex-auth` command.
 */
function runCodexAuth(raw: unknown): void {
  installCodexAuth({
    accountEnv: str(raw, 'accountEnv'),
    handleEnv: str(raw, 'handleEnv'),
    handlePattern: str(raw, 'handlePattern'),
    identityLifetimeSeconds: num(raw, 'identityLifetimeSeconds'),
    stubSignature: str(raw, 'stubSignature'),
    maxBytes: num(raw, 'maxBytes'),
  });
}

/**
 * Decodes and runs the `opencode-auth` command.
 */
function runOpenCodeAuth(raw: unknown): void {
  importOpenCodeAuth({
    handleEnv: str(raw, 'handleEnv'),
    handlePattern: str(raw, 'handlePattern'),
    dataDirectory: str(raw, 'dataDirectory'),
    cliTimeoutMs: num(raw, 'cliTimeoutMs'),
    cliOutputLimitBytes: num(raw, 'cliOutputLimitBytes'),
    externalExpiryMs: num(raw, 'externalExpiryMs'),
  });
}

/**
 * Allowed guest credential profile formats.
 */
const PROFILE_FORMATS: ReadonlyArray<GuestProfileFormat> = ['codex', 'claude', 'opaque'];

/**
 * Allowed profile transfer actions.
 */
const PROFILE_ACTIONS = ['read', 'write'] as const;

/**
 * Allowed Git repository object formats.
 */
const GIT_FORMATS = ['sha1', 'sha256'] as const;

/**
 * Decodes and runs the `profile-transfer` command.
 */
function runProfile(raw: unknown): void {
  runProfileTransfer({
    action: oneOf(raw, 'action', PROFILE_ACTIONS),
    home: str(raw, 'home'),
    directory: str(raw, 'directory'),
    file: str(raw, 'file'),
    format: oneOf(raw, 'format', PROFILE_FORMATS),
    maxBytes: num(raw, 'maxBytes'),
  });
}

/**
 * Decodes and runs the `verify-guest` command.
 */
function runVerifyGuest(raw: unknown): Promise<void> {
  return verifyGuest({
    home: str(raw, 'home'),
    guestArch: oneOf(raw, 'guestArch', GUEST_ARCHES),
    markerPath: str(raw, 'markerPath'),
    blockedHost: str(raw, 'blockedHost'),
    cliPath: str(raw, 'cliPath'),
    cliDigest: str(raw, 'cliDigest'),
    sessionPath: str(raw, 'sessionPath'),
    sessionDigest: str(raw, 'sessionDigest'),
  });
}

/**
 * Decodes and runs the `git-seed` command.
 */
function runGitSeed(raw: unknown): void {
  gitSeed({
    bundle: str(raw, 'bundle'),
    base: str(raw, 'base'),
    sourceRef: str(raw, 'sourceRef'),
    branch: str(raw, 'branch'),
    format: oneOf(raw, 'format', GIT_FORMATS),
  });
}

/**
 * Decodes and runs the `link-transcripts` command.
 */
function runLinkTranscripts(raw: unknown): void {
  if (!isRecord(raw) || !Array.isArray(raw.agents)) {
    throw new Error('Expected array for agents');
  }

  const agents: Array<AgentTranscriptLink> = raw.agents.map((item) => ({
    name: str(item, 'name'),
    relativePath: str(item, 'relativePath'),
  }));
  linkTranscripts({ shareDir: str(raw, 'shareDir'), agents });
}

/**
 * Decodes and runs the `live-sockets` command.
 */
function runLiveSockets(raw: unknown): number {
  const livePayload: Mutable<LiveSocketsPayload> = { prefix: str(raw, 'prefix') };
  const exactPath = optStr(raw, 'exactPath');
  if (exactPath !== undefined) {
    livePayload.exactPath = exactPath;
  }

  return queryLiveSockets(livePayload);
}

/**
 * Decodes and validates a `MergeJsonPayload` object.
 */
function decodeMergeJson(raw: unknown): MergeJsonPayload {
  if (!isRecord(raw)) {
    throw new Error('Expected object for merge-json');
  }

  const payload: Mutable<MergeJsonPayload> = {
    path: strList(raw.path, 'path'),
    update: jsonRecord(raw, 'update'),
  };
  if (raw.defaults !== undefined) {
    payload.defaults = jsonRecord(raw, 'defaults');
  }

  if (raw.privateDirectories !== undefined) {
    if (!Array.isArray(raw.privateDirectories)) {
      throw new Error('Expected array for privateDirectories');
    }

    payload.privateDirectories = raw.privateDirectories.map((entry) =>
      strList(entry, 'privateDirectories[]'),
    );
  }

  const requireEnvName = optStr(raw, 'requireEnv');
  if (requireEnvName !== undefined) {
    payload.requireEnv = requireEnvName;
  }

  return payload;
}

/**
 * Decodes and validates a `VerifyEgressPayload` object.
 */
function decodeVerifyEgress(raw: unknown): VerifyEgressPayload {
  const payload: Mutable<VerifyEgressPayload> = { blockedHost: str(raw, 'blockedHost') };
  const blockedIpv4Url = optStr(raw, 'blockedIpv4Url');
  const metadataHost = optStr(raw, 'metadataHost');
  const metadataPort = optNum(raw, 'metadataPort');
  const blockedIpv6Url = optStr(raw, 'blockedIpv6Url');
  if (blockedIpv4Url !== undefined) {
    payload.blockedIpv4Url = blockedIpv4Url;
  }

  if (metadataHost !== undefined) {
    payload.metadataHost = metadataHost;
  }

  if (metadataPort !== undefined) {
    payload.metadataPort = metadataPort;
  }

  if (blockedIpv6Url !== undefined) {
    payload.blockedIpv6Url = blockedIpv6Url;
  }

  return payload;
}

/**
 * Reads a required plain JSON object field from `raw`.
 */
function jsonRecord(raw: unknown, key: string): MergeJsonPayload['update'] {
  const value = isRecord(raw) ? raw[key] : undefined;
  if (!isJsonObject(value)) {
    throw new Error(`Expected object for ${key}`);
  }

  return value;
}

/**
 * Reads a required finite number field from `raw`.
 */
function num(raw: unknown, key: string): number {
  const value = optNum(raw, key);
  if (value === undefined) {
    throw new Error(`Expected finite number for ${key}`);
  }

  return value;
}

/**
 * Reads an optional finite number field from `raw`.
 */
function optNum(raw: unknown, key: string): number | undefined {
  if (
    !isRecord(raw) ||
    (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])))
  ) {
    throw new Error(`Expected finite number for ${key}`);
  }

  return raw[key];
}

runMain();
