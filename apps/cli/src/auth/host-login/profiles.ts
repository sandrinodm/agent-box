import type {
  AgentName,
  GrantIdentity,
  HostLoginAccess,
  HostLoginClient,
  NativeHostGrant,
} from '@agent-box/agent-api';
import type { HostTarget } from '@agent-box/host-platform';

import { assertGrantIdentity, changedIdentity, isHostGrantRejected } from '@agent-box/agent-api';
import { currentAccount, detectHostTarget } from '@agent-box/host-platform';
import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import type { Lock } from '../../lock.ts';
import type { HostLoginCommand, HostLoginRuntime } from './command.ts';

import { getAgent } from '../../agents.ts';
import { hostProfileDirectory, lockPath } from '../../home.ts';
import { withLock } from '../../lock.ts';
import { isMissingFile } from '../../private-files.ts';
import { HOST_LOGIN_RUNTIME, installedClient } from './command.ts';
import {
  assertPrivateDatabase,
  assertPrivateDirectory,
  makePrivateDirectory,
  readPrivateJson,
  writeProfileIdentity,
} from './store.ts';

/**
 * Names permitted for native profile directories.
 */
const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/**
 * Acceptable account and consent identifiers read from native state.
 */
const HOST_IDENTITY = /^[A-Za-z0-9_.:-]{1,128}$/u;

/**
 * Basename of the non-secret JSON file storing a profile's pinned account and consent identity.
 */
const PROFILE_IDENTITY_FILE = 'abx-identity.json';

/**
 * Coordinates identifying a private native host-login profile and its synchronization primitives.
 */
type HostProfile = {
  /**
   * Platform selected by the command dispatcher.
   */
  readonly target?: HostTarget | undefined;

  /**
   * Absolute path to the CLI state home containing profile directories and lock files.
   */
  readonly home: string;

  /**
   * File-lock implementation used to serialize all mutations and reads of this profile.
   */
  readonly lock: Lock;

  /**
   * The agent whose native host client owns the profile.
   */
  readonly client: AgentName;

  /**
   * Lowercase profile directory name validated against `PROFILE_NAME`.
   */
  readonly profile: string;
};

/**
 * Host profile parameters paired with the approved account identifier and optional forced refresh
 * flag.
 */
type SelectedHostProfile = HostProfile & {
  /**
   * Approved account identifier recorded when the profile was created; mismatches fail as rejected
   * grants.
   */
  readonly account: string;

  /**
   * When true, requires the native client to rotate the access token instead of reusing the current
   * one.
   */
  readonly refresh?: boolean;
};

/**
 * Creates a new native login in a dedicated private profile. Existing names cannot change grants.
 */
export const loginHostProfile = (
  options: HostProfile,
  runtime: HostLoginRuntime = HOST_LOGIN_RUNTIME,
): { account: string } => {
  const directory = profileDirectory(options, true);
  return withLock(options.lock, profileLock(options), () => {
    if (entryExists(directory)) {
      throw new Error('This host login profile already exists. Choose a new profile name.');
    }

    const staging = mkdtempSync(join(ownersDirectory(options), '.login-'));
    try {
      const client = hostLoginClient(options.client);
      const command = nativeCommand(client, staging, options.target);
      runtime.login(command, client.loginArgs);
      const access = nativeAccess(command, staging, runtime);
      const { account, identity } = client.readGrant(access);
      if (!isHostIdentity(account) || !isHostIdentity(identity)) {
        throw changedIdentity();
      }

      writeProfileIdentity(join(staging, PROFILE_IDENTITY_FILE), { account, identity });
      renameSync(staging, directory);
      return { account };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
};

/**
 * Selects an existing profile using only its private, non-secret identity.
 */
export const selectHostProfile = (options: HostProfile): { account: string } => {
  const directory = profileDirectory(options, false);
  return withLock(options.lock, profileLock(options), () => {
    assertPrivateDirectory(directory);
    const identity = readProfileIdentity(directory);
    const target = options.target ?? detectHostTarget();
    if (target.os === 'linux') {
      installedClient(nativeCommand(hostLoginClient(options.client), directory, target));
    }

    return { account: identity.account };
  });
};

/**
 * The selected native client could not supply an unexpired access token.
 */
export class HostAuthorityExpiredError extends Error {
  constructor() {
    super('The host access token has expired. Refresh the host profile and retry.');
  }
}

/**
 * True for a `HostAuthorityExpiredError`.
 */
export const isHostAuthorityExpired = (error: unknown): error is HostAuthorityExpiredError => {
  return error instanceof HostAuthorityExpiredError;
};

/**
 * Resolves an approved profile under its own lock and rejects changes of consent or account.
 */
export const resolveHostProfile = (
  options: SelectedHostProfile,
  runtime: HostLoginRuntime = HOST_LOGIN_RUNTIME,
): { token: string; expiresAt: number } => {
  const directory = profileDirectory(options, false);
  return withLock(options.lock, profileLock(options), () => {
    const selected = selectedIdentity(directory, options.account);
    const client = hostLoginClient(options.client);
    const access = nativeAccess(
      nativeCommand(client, directory, options.target),
      directory,
      runtime,
    );
    const before = readSelectedGrant(client, access, selected);
    const refresh = options.refresh === true;
    let token: string;
    try {
      token = client.resolveToken({ ...access, before, refresh, now: Date.now() });
    } catch (error) {
      if (
        options.target?.os === 'linux' &&
        before.expiresAt <= Date.now() &&
        !isHostGrantRejected(error)
      ) {
        throw new HostAuthorityExpiredError();
      }

      throw error;
    }

    const after = readSelectedGrant(client, access, selected);
    if (token !== after.token) {
      throw new Error('The host login changed during credential resolution. Retry the operation.');
    }

    if (options.refresh && before.token === after.token) {
      throw new Error('The native host client has not rotated the access token. Retry later.');
    }

    if (after.expiresAt <= Date.now()) {
      throw new HostAuthorityExpiredError();
    }

    return { token, expiresAt: after.expiresAt };
  });
};

/**
 * Reports whether the owner's native client rotates its token when asked. A client that does not
 * only renews a token that is close to expiry.
 */
export const refreshesOnDemand = (owner: AgentName): boolean =>
  hostLoginClient(owner).refreshOnDemand;

/**
 * Names the owner's native client in progress messages.
 */
export const hostLoginLabel = (owner: AgentName): string => hostLoginClient(owner).label;

/**
 * Delivers a current, unexpired bearer under the profile lock without refreshing. Returns false for
 * a superseded or expired token and throws when the approved account or consent changes.
 */
export const withCurrentHostToken = (
  options: SelectedHostProfile,
  token: string,
  deliver: () => void,
  runtime: HostLoginRuntime = HOST_LOGIN_RUNTIME,
): boolean => {
  const directory = profileDirectory(options, false);
  return withLock(options.lock, profileLock(options), () => {
    const selected = selectedIdentity(directory, options.account);
    const client = hostLoginClient(options.client);
    const access = nativeAccess(
      nativeCommand(client, directory, options.target),
      directory,
      runtime,
    );
    const current = readSelectedGrant(client, access, selected);
    if (current.token !== token || current.expiresAt <= Date.now()) {
      return false;
    }

    deliver();
    return true;
  });
};

/**
 * Validates that `directory` is private and its recorded identity matches the expected `account`.
 * Throws `HostGrantRejectedError` when the recorded account differs.
 */
const selectedIdentity = (directory: string, account: string): GrantIdentity => {
  assertPrivateDirectory(directory);
  const selected = readProfileIdentity(directory);
  if (selected.account !== account) {
    throw changedIdentity();
  }

  return selected;
};

/**
 * Reads the native client's current grant and asserts its account and consent identity still match
 * `selected`.
 */
const readSelectedGrant = (
  client: HostLoginClient,
  access: HostLoginAccess,
  selected: GrantIdentity,
): NativeHostGrant => {
  const grant = client.readGrant(access);
  assertGrantIdentity(selected, grant);
  return grant;
};

/**
 * Validates the profile name and home path, ensures every ancestor directory is private (creating
 * missing directories when `create` is true), and returns the profile directory path.
 */
const profileDirectory = (options: HostProfile, create: boolean): string => {
  if (!PROFILE_NAME.test(options.profile) || !isAbsolute(options.home)) {
    throw new Error('Host login needs an absolute state directory and a lowercase profile name.');
  }

  const base = ownersDirectory(options);
  const profiles = join(options.home, 'profiles');
  const directories = [options.home, profiles, join(profiles, 'host'), base];
  for (const path of directories) {
    if (create) {
      makePrivateDirectory(path, path === options.home);
    } else {
      assertPrivateDirectory(path);
    }
  }

  return join(base, options.profile);
};

/**
 * Returns the parent directory under `home` that isolates host-login profiles for `options.client`.
 */
const ownersDirectory = (options: HostProfile): string => {
  return hostProfileDirectory(options.home, options.client);
};

/**
 * Returns the lock that serializes every use of one host login profile.
 */
const profileLock = (options: HostProfile): string => {
  return lockPath(options.home, 'profiles', 'host', options.client, options.profile + '.lock');
};

/**
 * Checks with `lstatSync` whether any filesystem entry (including a symlink) exists at `path`.
 */
const entryExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }

    throw new Error('Could not check the private host login profile.', { cause: error });
  }
};

/**
 * Finds the native host client of the agent's host-login mode. Profiles are keyed by agent id.
 */
const hostLoginClient = (agent: AgentName): HostLoginClient => {
  const mode = getAgent(agent)?.authModes.find((candidate) => candidate.kind === 'host-login');
  if (mode?.kind !== 'host-login' || mode.client.agent !== agent) {
    throw missingClient();
  }

  return mode.client;
};

/**
 * A saved selection must identify an installed adapter with a pinned native client.
 */
const missingClient = (): Error =>
  new Error('No pinned native client is available for this host login.');

/**
 * Builds the pinned `HostLoginCommand` for `client`, scoping `HOME` and client variables to `home`.
 */
const nativeCommand = (
  client: HostLoginClient,
  home: string,
  target = detectHostTarget(),
): HostLoginCommand => {
  const install = getAgent(client.agent)?.install;
  if (install === undefined) {
    throw missingClient();
  }

  return {
    target,
    owner: client.agent,
    linuxPackage: client.linuxPackage,
    helper: client.helper,
    version: install.version,
    versionOutput: client.versionOutput(install.version),
    environment: { HOME: home, ...client.environment(home) },
    trustedRoots: client.trustedRoots?.(currentAccount().homedir) ?? [],
  };
};

/**
 * Binds the runtime and the private-file rules to one pinned command and profile home, so a client
 * can only reach the native binary and its own private files through the host's checks.
 */
const nativeAccess = (
  command: HostLoginCommand,
  home: string,
  runtime: HostLoginRuntime,
): HostLoginAccess => ({
  home,
  capture: (args) => runtime.capture(command, args),
  captureProgram: (program, args) => runtime.captureProgram(command, program, args),
  readDatabase: (path, query) => {
    assertPrivateDatabase(home, path);
    return runtime.readDatabase(command, path, query);
  },
  readPrivateJson,
  assertPrivateDatabase: (path) => assertPrivateDatabase(home, path),
});

/**
 * Reads and validates `abx-identity.json` from `directory`, throwing `HostGrantRejectedError` if
 * malformed.
 */
const readProfileIdentity = (directory: string): GrantIdentity => {
  const entry: unknown = readPrivateJson(join(directory, PROFILE_IDENTITY_FILE));
  if (typeof entry !== 'object' || entry === null) {
    throw changedIdentity();
  }

  if (!('account' in entry) || !isHostIdentity(entry.account)) {
    throw changedIdentity();
  }

  if (!('identity' in entry) || !isHostIdentity(entry.identity)) {
    throw changedIdentity();
  }

  return { account: entry.account, identity: entry.identity };
};

/**
 * Type guard checking that a parsed JSON field is a non-empty identifier matching `HOST_IDENTITY`.
 */
const isHostIdentity = (value: unknown): value is string => {
  return typeof value === 'string' && HOST_IDENTITY.test(value);
};
