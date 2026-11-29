import type { JsonObject } from './json.ts';

/**
 * Supported guest Linux CPU architectures for verified artifacts and templates.
 */
export const GUEST_ARCHES = ['amd64', 'arm64'] as const;

/**
 * Supported guest Linux CPU architecture for verified artifacts and templates.
 */
export type GuestArch = (typeof GUEST_ARCHES)[number];

/**
 * Supported hash algorithms for pinned archive downloads.
 */
export type ArchiveHash = 'sha256' | 'sha512';

/**
 * Credential profile serialization formats handled inside the guest.
 */
export type GuestProfileFormat = 'codex' | 'claude' | 'opaque';

/**
 * Payload for atomically merging adapter-owned fields into a guest JSON config file.
 */
export type MergeJsonPayload = {
  /**
   * Home-relative path segments ending with the target JSON file name.
   */
  readonly path: ReadonlyArray<string>;

  /**
   * Recursive JSON patch object merged over the existing file or `defaults`.
   */
  readonly update: JsonObject;

  /**
   * Base JSON object applied only when the target file does not yet exist.
   */
  readonly defaults?: JsonObject;

  /**
   * Home-relative directory segment chains created and verified with no group or world access
   * (`0o077` forbidden).
   */
  readonly privateDirectories?: ReadonlyArray<ReadonlyArray<string>>;

  /**
   * Optional environment variable name that must be non-empty before any directory is created.
   */
  readonly requireEnv?: string;
};

/**
 * Payload for checking that a guest environment variable is non-empty.
 */
export type RequireEnvPayload = {
  /**
   * Environment variable name to verify in `process.env`.
   */
  readonly name: string;
};

/**
 * Payload for installing the managed Codex guest authentication stub.
 */
export type CodexAuthPayload = {
  /**
   * Environment variable name carrying the validated Codex account identifier.
   */
  readonly accountEnv: string;

  /**
   * Environment variable name carrying the managed proxy access handle.
   */
  readonly handleEnv: string;

  /**
   * Regular expression source string that the access handle must match.
   */
  readonly handlePattern: string;

  /**
   * Lifetime in seconds added to `iat` when computing the stub JWT `exp` claim.
   */
  readonly identityLifetimeSeconds: number;

  /**
   * Trailing marker segment appended to the stub JWT to distinguish managed stubs from native
   * logins.
   */
  readonly stubSignature: string;

  /**
   * Maximum size in bytes allowed when reading an existing `$CODEX_HOME/auth.json` file.
   */
  readonly maxBytes: number;
};

/**
 * Payload for importing the managed OpenCode ChatGPT handle inside the guest.
 */
export type OpenCodeAuthPayload = {
  /**
   * Environment variable name carrying the managed proxy access handle.
   */
  readonly handleEnv: string;

  /**
   * Regular expression source string that the access handle must match.
   */
  readonly handlePattern: string;

  /**
   * Home-relative path that `$XDG_DATA_HOME` must resolve to before importing credentials.
   */
  readonly dataDirectory: string;

  /**
   * Per-invocation timeout in milliseconds for `opencode auth` subprocesses.
   */
  readonly cliTimeoutMs: number;

  /**
   * Maximum stdout/stderr buffer size in bytes for `opencode auth` subprocesses.
   */
  readonly cliOutputLimitBytes: number;

  /**
   * Expiration timestamp in Unix epoch milliseconds stored on the imported OAuth record.
   */
  readonly externalExpiryMs: number;
};

/**
 * Payload for probing a Claude JSONL transcript for saved dialogue.
 */
export type ClaudeProbePayload = {
  /**
   * Claude session identifier matched against each transcript entry's `sessionId` field.
   */
  readonly id: string;

  /**
   * Absolute path to the JSONL transcript file opened with `O_NOFOLLOW`.
   */
  readonly path: string;
};

/**
 * Payload for reading or writing a designated guest login profile file via base64 stdio.
 */
export type ProfileTransferPayload = {
  /**
   * Direction of transfer: `'read'` extracts to base64 stdout; `'write'` merges or deletes from
   * base64 stdin.
   */
  readonly action: 'read' | 'write';

  /**
   * Absolute guest home directory validated for non-root caller ownership.
   */
  readonly home: string;

  /**
   * Slash-delimited path below `home` holding the credential file; upward `..` traversal is
   * rejected.
   */
  readonly directory: string;

  /**
   * Single-segment credential file name inside `directory`.
   */
  readonly file: string;

  /**
   * Serialization format used to extract or merge the credential grant within the file.
   */
  readonly format: GuestProfileFormat;

  /**
   * Maximum byte size enforced on non-Claude profile files and on extracted credential grants.
   */
  readonly maxBytes: number;
};

/**
 * Optional native binary sub-package accompanying a pinned npm tarball.
 */
export type NpmNativeTarball = {
  /**
   * HTTPS URL of the pinned native platform npm tarball.
   */
  readonly url: string;

  /**
   * Expected `sha512-<base64>` Subresource Integrity digest for the native tarball.
   */
  readonly integrity: string;

  /**
   * Scoped or unscoped npm package name under `node_modules/` where the tarball is extracted.
   */
  readonly packageName: string;

  /**
   * Relative path inside the extracted native package to the ELF binary verified against
   * `guestArch`.
   */
  readonly executable: string;

  /**
   * Expected Linux ELF64 target architecture of the native binary.
   */
  readonly guestArch: GuestArch;

  /**
   * Relative path inside the installed parent package to the executable launcher script.
   */
  readonly launcher: string;

  /**
   * Absolute installation directory where the staged package tree is moved.
   */
  readonly target: string;

  /**
   * Absolute symlink path created on `PATH` pointing to `join(target, launcher)`.
   */
  readonly symlink: string;
};

/**
 * Reviewed npm projects whose lockfiles and manifests are embedded in the guest CLI.
 */
export const NPM_LOCK_PROFILES = ['pi-1.7.0'] as const;

/**
 * Selects an embedded npm project at its exact release.
 */
export type NpmLockProfile = (typeof NPM_LOCK_PROFILES)[number];

/**
 * Discriminated payload describing one pinned agent artifact installed during image build.
 */
export type InstallAgentPayload =
  | {
      readonly kind: 'npm-lock';
      readonly profile: NpmLockProfile;
      readonly target: string;
      readonly executable: string;
    }
  | {
      readonly kind: 'npm-tarball';
      readonly url: string;
      readonly integrity: string;
      readonly registry: string;
      readonly native?: NpmNativeTarball;
    }
  | {
      readonly kind: 'tarball';
      readonly url: string;
      readonly hash: ArchiveHash;
      readonly digest: string;
      readonly member: string;
      readonly executable: string;
      readonly guestArch: GuestArch;
    }
  | {
      readonly kind: 'directory-tarball';
      readonly url: string;
      readonly hash: ArchiveHash;
      readonly digest: string;
      readonly root: string;
      readonly launcher: string;
      readonly target: string;
      readonly executable: string;
      readonly guestArch: GuestArch;
      readonly requiredFiles: ReadonlyArray<string>;
    };

/**
 * Payload for checking offline egress denial inside a guest VM.
 */
export type VerifyEgressPayload = {
  /**
   * Hostname passed to `getent ahosts` that must fail DNS resolution.
   */
  readonly blockedHost: string;

  /**
   * Optional direct IPv4 URL probed with `curl` that must fail to connect.
   */
  readonly blockedIpv4Url?: string;

  /**
   * Optional cloud metadata IP or hostname probed over TCP that must fail to connect.
   */
  readonly metadataHost?: string;

  /**
   * TCP port paired with `metadataHost`; defaults to `80` when omitted.
   */
  readonly metadataPort?: number;

  /**
   * Optional direct IPv6 URL probed with `curl`; defaults to Cloudflare's IPv6 literal when
   * omitted.
   */
  readonly blockedIpv6Url?: string;
};

/**
 * Payload for verifying a restored template clone before publication.
 */
export type VerifyGuestPayload = {
  /**
   * Expected home directory path of the unprivileged `agent` user.
   */
  readonly home: string;

  /**
   * Expected Debian architecture reported by `dpkg --print-architecture`.
   */
  readonly guestArch: GuestArch;

  /**
   * Path of the image-builder marker file that must have been removed before verification.
   */
  readonly markerPath: string;

  /**
   * Hostname that must fail DNS resolution during the offline egress check.
   */
  readonly blockedHost: string;

  /**
   * Absolute path to the root-owned `abx-guest` binary verified for mode `0755` and digest.
   */
  readonly cliPath: string;

  /**
   * Expected lowercase SHA-256 hex digest of the file at `cliPath`.
   */
  readonly cliDigest: string;

  /**
   * Absolute path to the root-owned `abx-session` helper verified for mode `0755` and digest.
   */
  readonly sessionPath: string;

  /**
   * Expected lowercase SHA-256 hex digest of the file at `sessionPath`.
   */
  readonly sessionDigest: string;
};

/**
 * Payload for seeding an empty guest `/work` directory from a host-generated Git bundle.
 */
export type GitSeedPayload = {
  /**
   * Path inside the guest to the host-generated Git bundle file.
   */
  readonly bundle: string;

  /**
   * Commit object ID checked out as the initial HEAD of `branch`.
   */
  readonly base: string;

  /**
   * Refspec fetched from `bundle` to import the base history.
   */
  readonly sourceRef: string;

  /**
   * Local task branch name initialized and checked out at `base`.
   */
  readonly branch: string;

  /**
   * Git object hash algorithm passed to `git init --object-format`.
   */
  readonly format: 'sha1' | 'sha256';
};

/**
 * Payload for packing guest commits into a strictly size-bounded Git bundle.
 */
export type GitPackPayload = {
  /**
   * Tip ref or commit included in `git bundle create`.
   */
  readonly ref: string;

  /**
   * Exclusive base commit OID (`^base`) whose ancestry is omitted from the bundle.
   */
  readonly base: string;

  /**
   * Destination file path created exclusively with `O_CREAT | O_EXCL` and mode `0600`.
   */
  readonly output: string;

  /**
   * Positive integer byte ceiling; streams exceeding this limit kill Git and delete `output`.
   */
  readonly maxBytes: number;
};

/**
 * One agent transcript mapping below the guest home directory.
 */
export type AgentTranscriptLink = {
  /**
   * Subdirectory name created under `shareDir` for this agent's transcripts.
   */
  readonly name: string;

  /**
   * Path relative to `$HOME` replaced with a symlink pointing into `shareDir`.
   */
  readonly relativePath: string;
};

/**
 * Payload for linking agent transcript directories into the box's shared mount.
 */
export type LinkTranscriptsPayload = {
  /**
   * Absolute path to the shared mount directory inside the guest where transcripts are persisted.
   */
  readonly shareDir: string;

  /**
   * Agent transcript mappings to migrate and symlink into `shareDir`.
   */
  readonly agents: ReadonlyArray<AgentTranscriptLink>;
};

/**
 * Payload for writing Claude Code's managed settings retention override if absent.
 */
export type ClaudeRetentionPayload = {
  /**
   * Absolute path to Claude Code's managed `settings.json` file; left untouched if it already
   * exists.
   */
  readonly settingsPath: string;

  /**
   * Retention duration in days written to the `cleanupPeriodDays` setting.
   */
  readonly cleanupPeriodDays: number;
};

/**
 * Payload for querying listening abx terminal sockets in `/proc/net/unix`.
 */
export type LiveSocketsPayload = {
  /**
   * Required path prefix matched against listening socket paths in `/proc/net/unix`.
   */
  readonly prefix: string;

  /**
   * Optional exact socket path; when set, exits `0` if listening or `1` otherwise without printing
   * paths.
   */
  readonly exactPath?: string;
};

/**
 * Complete typed map of every `abx-guest` subcommand to its JSON payload.
 */
export type GuestCommandPayloads = {
  /**
   * Atomically merges adapter-owned fields into a guest JSON config file.
   */
  readonly 'merge-json': MergeJsonPayload;

  /**
   * Asserts that a required guest environment variable is non-empty.
   */
  readonly 'require-env': RequireEnvPayload;

  /**
   * Installs the managed Codex external-token auth stub into `$CODEX_HOME/auth.json`.
   */
  readonly 'codex-auth': CodexAuthPayload;

  /**
   * Imports the managed OpenCode ChatGPT handle into OpenCode's standalone auth store.
   */
  readonly 'opencode-auth': OpenCodeAuthPayload;

  /**
   * Probes a Claude JSONL transcript file for saved user or assistant dialogue.
   */
  readonly 'claude-probe': ClaudeProbePayload;

  /**
   * Reads or writes a guest credential profile file over base64 stdio.
   */
  readonly 'profile-transfer': ProfileTransferPayload;

  /**
   * Downloads, verifies, and installs a pinned agent artifact during image build.
   */
  readonly 'install-agent': InstallAgentPayload;

  /**
   * Verifies account identity, helpers, architecture, and egress isolation on a restored template.
   */
  readonly 'verify-guest': VerifyGuestPayload;

  /**
   * Verifies that disallowed DNS, IPv4/IPv6, and metadata egress probes fail.
   */
  readonly 'verify-egress': VerifyEgressPayload;

  /**
   * Initializes an empty `/work` directory from a host-generated Git bundle.
   */
  readonly 'git-seed': GitSeedPayload;

  /**
   * Packs guest commits into a size-bounded Git bundle file.
   */
  readonly 'git-pack': GitPackPayload;

  /**
   * Migrates and symlinks agent transcript directories into the box's shared mount.
   */
  readonly 'link-transcripts': LinkTranscriptsPayload;

  /**
   * Writes Claude Code's managed retention override when no settings file exists yet.
   */
  readonly 'claude-retention': ClaudeRetentionPayload;

  /**
   * Lists or checks listening abx terminal sockets from `/proc/net/unix`.
   */
  readonly 'live-sockets': LiveSocketsPayload;
};

/**
 * Subcommand names supported by `/usr/local/libexec/abx-guest`.
 */
export type GuestCommandName = keyof GuestCommandPayloads;

/**
 * Process timeout and Node runtime limits for one `abx-guest` invocation.
 */
export type GuestCommandOptions = {
  /**
   * Duration string passed to `timeout` before sending `SIGTERM` (for example `'5s'`).
   */
  readonly timeout: string;

  /**
   * Grace period string passed to `timeout --kill-after` before sending `SIGKILL`; defaults to
   * `'1s'`.
   */
  readonly killAfter?: string;

  /**
   * Extra CLI flags passed to `node` before `/usr/local/libexec/abx-guest`.
   */
  readonly nodeFlags?: ReadonlyArray<string>;
};
