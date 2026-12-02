import type { NpmLockProfile } from '@agent-box/guest';

import type { HostLoginClient } from './host-login.ts';

/**
 * Name of a built-in agent adapter.
 */
export type AgentName = 'claude' | 'codex' | 'opencode' | 'pi' | 'agy' | 'cursor';

/**
 * Host credential substitution for exactly one guest environment variable and HTTPS host. The shape
 * matches the backend's credential binding, so the same value describes both.
 */
export type AgentCredential = {
  /**
   * Stable binding identifier used by the backend to scope its placeholder handle.
   */
  readonly name: string;

  /**
   * Guest environment variable name that receives the opaque placeholder handle.
   */
  readonly env: string;

  /**
   * Single HTTPS hostname where the backend substitutes the real host secret on outbound requests.
   */
  readonly host: string;
};

/**
 * One bounded model turn that proves a credential route works. The success check receives untrusted
 * guest output and must return false for anything it cannot decode.
 */
export type AuthProbe = {
  /**
   * Agent CLI arguments passed to `launch` to run a single non-interactive verification turn.
   */
  readonly args: ReadonlyArray<string>;

  /**
   * Extra guest environment variables applied only while running the verification probe.
   */
  readonly environment?: Readonly<Record<string, string>>;

  /**
   * Validates untrusted probe stdout and returns true only when the expected reply is confirmed.
   */
  readonly success: (output: string) => boolean;
};

/**
 * Fixed Linux credential store for a single-agent guest profile.
 */
export type GuestProfile = {
  /**
   * Guest home-relative directory holding the agent's native credential store.
   */
  readonly directory: string;

  /**
   * Credential filename inside `directory` that is extracted or restored across boxes.
   */
  readonly file: string;

  /**
   * Serialization format used by guest profile transfer commands to merge or copy `file`.
   */
  readonly format: 'codex' | 'claude' | 'opaque';
};

/**
 * Account identity selected through a host-managed login.
 */
export type HostLogin = {
  /**
   * Host profile name under which the native client's login home is stored.
   */
  readonly profile: string;

  /**
   * Provider account or workspace identifier bound to the approved grant.
   */
  readonly account: string;
};

/**
 * Shared provider, method, and diagnostic description carried by every authentication mode.
 */
type ModeIdentity = {
  /**
   * Upstream provider key (for example `anthropic`, `openai`, or `google`).
   */
  readonly provider: string;

  /**
   * Authentication method key within `provider` (for example `api-key`, `login`, or `account`).
   */
  readonly mode: string;

  /**
   * User-facing guidance or verification note shown in auth status and error messages.
   */
  readonly detail: string;
};

/**
 * Optional guest networking, environment, CLI arguments, and pre-launch hook contributed by a mode.
 */
type GuestSetup = {
  /**
   * HTTPS hosts the mode needs in addition to its credential endpoint.
   */
  readonly hosts?: ReadonlyArray<string>;

  /**
   * Extra guest environment variables merged into the agent process when this mode is active.
   */
  readonly environment?: Readonly<Record<string, string>>;

  /**
   * Additional CLI arguments prepended or forwarded to the agent when this mode is selected.
   */
  readonly guestArgs?: ReadonlyArray<string>;

  /**
   * Guest command run as the agent user before the agent starts. A non-zero exit aborts launch.
   */
  readonly prepareGuest?: ReadonlyArray<string>;
};

/**
 * A route the agent offers upstream that a box cannot use. The detail says what to select instead.
 */
export type UnsupportedAuthMode = ModeIdentity & { readonly kind: 'unsupported' };

/**
 * A static secret held on the host and substituted by the backend for one endpoint.
 */
export type CredentialAuthMode = ModeIdentity &
  GuestSetup & {
    readonly kind: 'credential';
    readonly credential: AgentCredential;
    readonly probe?: AuthProbe;
  };

/**
 * A renewable login owned by a native host client. The guest only receives the backend's handle.
 */
export type HostLoginAuthMode = ModeIdentity &
  GuestSetup & {
    readonly kind: 'host-login';

    /**
     * The native host client that signs in and renews. Its `agent` keys the host profiles.
     */
    readonly client: HostLoginClient;
    readonly credential: AgentCredential;

    /**
     * Guest variables derived from the selected account, never from a bearer.
     */
    readonly loginEnvironment?: (login: HostLogin) => Record<string, string>;
    readonly probe?: AuthProbe;
  };

/**
 * A login the agent performs, stores and renews inside the guest.
 */
export type NativeLoginAuthMode = ModeIdentity &
  GuestSetup & {
    readonly kind: 'native-login';
    readonly hosts: ReadonlyArray<string>;

    /**
     * Native account administration commands run outside detachable conversations.
     */
    readonly accountCommands?: ReadonlyArray<string>;
    readonly guestProfile?: GuestProfile;
  };

/**
 * Support applies to a single agent, provider and authentication method.
 */
export type AgentAuthMode =
  | UnsupportedAuthMode
  | CredentialAuthMode
  | HostLoginAuthMode
  | NativeLoginAuthMode;

/**
 * Install metadata consumed by the credential-free template builder.
 */
type Artifact =
  | {
      readonly kind: 'npm-lock';
      readonly packageName: string;
      readonly profile: NpmLockProfile;
    }
  | {
      readonly kind: 'npm';
      readonly packageName: string;
      readonly tarball?: {
        readonly url: string;
        readonly integrity: string;
        readonly native?: {
          readonly packageName: string;
          readonly url: string;
          readonly integrity: string;
          readonly executable: string;
          readonly launcher: string;
        };
      };
    }
  | {
      readonly kind: 'tarball';
      readonly host: string;
      readonly url: string;
      readonly hash: 'sha256' | 'sha512';
      readonly digest: string;
      readonly member: string;
    }
  | {
      readonly kind: 'directory-tarball';
      readonly host: string;
      readonly url: string;
      readonly hash: 'sha256' | 'sha512';
      readonly digest: string;
      readonly root: string;
      readonly launcher: string;
      readonly requiredFiles: ReadonlyArray<string>;
    };

/**
 * An architecture-selected artifact and its pinned release version.
 */
export type AgentInstall = Artifact & { readonly version: string };

/**
 * Identifies a fresh or resumed conversation when the agent supports exact IDs.
 */
export type AgentConversation = {
  /**
   * Exact conversation or session identifier passed to the agent CLI.
   */
  readonly id: string;

  /**
   * Whether `id` starts a new session (`fresh`) or attaches to a saved transcript (`resume`).
   */
  readonly kind: 'fresh' | 'resume';
};

/**
 * Provider-hosted tools an agent can load from the signed-in account, such as claude.ai connectors.
 * They are off unless the user opts in, because they act with the account's permissions on services
 * outside the box.
 */
export type AgentConnectors = {
  /**
   * User-facing explanation of what turning connectors on grants and which modes can use them.
   */
  readonly detail: string;

  /**
   * `mode` keys whose login carries the scope connectors need. Other modes ignore the setting.
   */
  readonly modes: ReadonlyArray<string>;

  /**
   * HTTPS hosts allowed only while connectors are on for a mode that can use them.
   */
  readonly hosts: ReadonlyArray<string>;

  /**
   * Guest environment that keeps the agent from loading connectors, applied whenever they are off
   * or the selected mode cannot use them.
   */
  readonly disabledEnvironment: Readonly<Record<string, string>>;
};

/**
 * Guest launch arguments and supported authentication modes for one coding agent.
 */
export type AgentAdapter = {
  /**
   * Unique built-in adapter identifier used for CLI selection, image recipes, and profile keys.
   */
  readonly id: AgentName;

  /**
   * Absolute guest path when the CLI uses a dedicated launcher.
   */
  readonly executable?: string;

  /**
   * HTTPS hosts the agent needs when no authentication mode is selected.
   */
  readonly hosts: ReadonlyArray<string>;

  /**
   * Base guest environment variables set on every launch before mode-specific overrides.
   */
  readonly environment: Readonly<Record<string, string>>;

  /**
   * Ordered list of supported and explicitly unsupported authentication routes for this agent.
   */
  readonly authModes: ReadonlyArray<AgentAuthMode>;

  /**
   * `mode` key that `abx auth set` selects when `--mode` is omitted. Leave it out when every mode
   * should be chosen explicitly.
   */
  readonly defaultAuthMode?: string;

  /**
   * Account-hosted tools the user can opt into, when the agent offers any.
   */
  readonly connectors?: AgentConnectors;

  /**
   * Pinned release and reviewed Linux artifacts for each native guest.
   */
  readonly install: {
    /**
     * Version shared by the guest and native login clients.
     */
    readonly version: string;

    /**
     * Reviewed ARM64 distribution.
     */
    readonly arm64: Artifact;

    /**
     * Reviewed AMD64 distribution, when available.
     */
    readonly amd64?: Artifact;
  };

  /**
   * Directory below the guest home where the agent writes its conversation transcripts. A box links
   * it into its host-backed transcript share, so the files outlive the VM.
   */
  readonly transcripts?: string;

  /**
   * Guest probe returning 0 for saved dialogue, 1 for no file or 3 for an unused transcript.
   */
  readonly conversationProbe?: (id: string) => Array<string>;

  /**
   * Builds the full guest command vector for the agent, folding in optional conversation flags and
   * forwarding `args` verbatim.
   */
  readonly launch: (args: ReadonlyArray<string>, conversation?: AgentConversation) => Array<string>;
};

/**
 * A mode whose credential stays on the host and reaches the guest only as a backend handle.
 */
export type BoundAuthMode = CredentialAuthMode | HostLoginAuthMode;

/**
 * Narrows a mode to the two kinds that declare a host credential binding.
 */
export const bindsCredential = (mode: AgentAuthMode): mode is BoundAuthMode => {
  return mode.kind === 'credential' || mode.kind === 'host-login';
};

/**
 * Reports whether connectors take effect for a box: the user turned them on, the agent offers them
 * and the selected mode's login carries the scope they need. A missing mode never qualifies.
 */
export const connectorsActive = (
  agent: AgentAdapter,
  mode: AgentAuthMode | undefined,
  enabled: boolean,
): boolean => {
  if (!enabled || mode === undefined || agent.connectors === undefined) {
    return false;
  }

  return agent.connectors.modes.includes(mode.mode);
};
