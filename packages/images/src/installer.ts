import type { AgentAdapter, AgentInstall } from '@agent-box/agent-api';
import type { InstallAgentPayload } from '@agent-box/guest';
import type { GuestArch } from '@agent-box/host-platform';
import type { Vm } from '@agent-box/smolvm';

import { guestCommand } from '@agent-box/guest';

import { DEBIAN_MIRROR, NPM_REGISTRY } from './base.ts';
import { ImageError } from './errors.ts';
import { runGuest } from './guest.ts';

/**
 * Whitespace delimiter used to split `--version` stdout tokens when checking the installed agent
 * version.
 */
const VERSION_SEPARATOR = /\s+/u;

/**
 * Maximum guest runtime allowed for downloading, verifying and installing a pinned tarball.
 */
const INSTALL_TIMEOUT_SECONDS = 300;

/**
 * Registry installs can spend longer downloading and unpacking dependencies on smaller hosts.
 */
const REGISTRY_INSTALL_TIMEOUT_SECONDS = 540;

/**
 * Grace period before `SIGKILL` if a timed-out guest installer ignores `SIGTERM`.
 */
const INSTALL_KILL_AFTER = '5s';

/**
 * Host deadline in milliseconds, leaving time for the guest watchdog and its kill grace to finish.
 */
const INSTALL_HOST_TIMEOUT_MS = 10 * 60_000;

/**
 * A pinned guest executable and its verified installation source.
 */
export type InstalledAgent = {
  /**
   * Agent identifier used as the default binary name, sort key, and non-npm install identity
   * prefix.
   */
  readonly command: string;

  /**
   * Native architecture required of executable archive members.
   */
  readonly guestArch: GuestArch;

  /**
   * Absolute path inside the guest where the installed agent launcher or binary is placed.
   */
  readonly executable: string;

  /**
   * Pinned architecture-specific installer descriptor and version metadata for this agent.
   */
  readonly source: AgentInstall;
};

/**
 * Selects pinned installs in a stable order. Rejects duplicate agents.
 */
export const installSelection = (
  agents: ReadonlyArray<AgentAdapter>,
  guestArch: GuestArch,
): Array<InstalledAgent> => {
  const installed: Array<InstalledAgent> = [];
  const seen = new Set<string>();
  for (const agent of agents) {
    if (seen.has(agent.id)) {
      throw new Error('Specify each template agent once.');
    }

    const artifact = agent.install[guestArch];
    if (
      artifact === undefined ||
      (guestArch === 'amd64' && artifact.kind === 'npm' && artifact.tarball === undefined)
    ) {
      throw new ImageError(
        'image-invalid',
        'No reviewed ' + guestArch + ' installer for ' + agent.id + '.',
      );
    }

    seen.add(agent.id);
    installed.push({
      command: agent.id,
      guestArch,
      executable: agent.executable ?? `/usr/local/bin/${agent.id}`,
      source: { ...artifact, version: agent.install.version },
    });
  }

  return installed.toSorted((left, right) => left.command.localeCompare(right.command));
};

/**
 * Derives the metadata identity for a pinned agent install.
 */
export const installIdentity = ({ command, source }: InstalledAgent): string => {
  if (source.kind === 'npm' || source.kind === 'npm-lock') {
    return source.packageName + '@' + source.version;
  }

  return command + '@' + source.version + ':' + source.digest;
};

/**
 * Splits the recorded install identities of an image, as `installIdentity` joins them.
 */
export const parseSelection = (selection: string): Array<string> =>
  selection === '' ? [] : selection.split(',');

/**
 * Returns the ids of the agents an image installs, in the order given. Matches each identity by
 * package or command name, ignoring the pinned version, so an image built by an older abx still
 * counts an agent whose pin has since changed.
 */
export const installedAgents = (
  identities: ReadonlyArray<string>,
  agents: ReadonlyArray<AgentAdapter>,
  guestArch: GuestArch,
): Array<string> => {
  const names = new Set(identities.map(identityName));
  return agents.flatMap((agent) => (names.has(installName(agent, guestArch)) ? [agent.id] : []));
};

/**
 * The name part of an install identity: everything before the version's `@`.
 */
export const identityName = (identity: string): string => {
  const separator = identity.lastIndexOf('@');
  return separator > 0 ? identity.slice(0, separator) : identity;
};

/**
 * The name `installIdentity` records for an agent: its npm package or its command.
 */
const installName = (agent: AgentAdapter, guestArch: GuestArch): string => {
  const source = agent.install[guestArch];
  return source?.kind === 'npm' || source?.kind === 'npm-lock' ? source.packageName : agent.id;
};

/**
 * Returns the package source hosts needed while building the image.
 */
export const buildHosts = (installed: Array<InstalledAgent>): Array<string> => {
  const hosts = [DEBIAN_MIRROR];
  for (const { source } of installed) {
    hosts.push(source.kind === 'npm' || source.kind === 'npm-lock' ? NPM_REGISTRY : source.host);
  }

  return hosts;
};

/**
 * Installs the pinned package as root. Throws if the guest command fails.
 */
export const installAgent = (vm: Vm, agent: InstalledAgent): void => {
  runGuest(vm, installerArgs(agent), 'install the pinned ' + agent.command + ' package', {
    deadline: {
      hostMs: INSTALL_HOST_TIMEOUT_MS,
      guestSeconds: installTimeoutSeconds(agent.source),
    },
  });
};

/**
 * Runs the installed executable as the guest user and requires the pinned version.
 */
export const verifyAgent = (vm: Vm, agent: InstalledAgent): void => {
  const output = runGuest(vm, [agent.executable, '--version'], 'verify ' + agent.command, {
    user: 'agent',
  });
  const versions = output.trim().split(VERSION_SEPARATOR);
  if (!versions.includes(agent.source.version) && !versions.includes('v' + agent.source.version)) {
    throw new Error('Unexpected guest version for ' + agent.command + '.');
  }
};

/**
 * Builds the guest command that downloads, verifies and installs one pinned agent artifact.
 */
export const installerArgs = (agent: InstalledAgent): Array<string> => {
  const { source, command } = agent;
  const timeout = `${installTimeoutSeconds(source)}s`;
  const limits = { timeout, killAfter: INSTALL_KILL_AFTER };
  if (source.kind === 'npm-lock') {
    return guestCommand(
      'install-agent',
      {
        kind: 'npm-lock',
        profile: source.profile,
        target: `/opt/agent-box/${command}-${source.version}`,
        executable: agent.executable,
      },
      limits,
    );
  }

  if (source.kind === 'npm') {
    if (source.tarball !== undefined) {
      const { url, integrity, native } = source.tarball;
      const payload: InstallAgentPayload =
        native === undefined
          ? { kind: 'npm-tarball', url, integrity, registry: NPM_REGISTRY }
          : {
              kind: 'npm-tarball',
              url,
              integrity,
              registry: NPM_REGISTRY,
              native: {
                url: native.url,
                integrity: native.integrity,
                packageName: native.packageName,
                executable: native.executable,
                guestArch: agent.guestArch,
                launcher: native.launcher,
                target: '/usr/local/lib/node_modules/' + source.packageName,
                symlink: agent.executable,
              },
            };
      return guestCommand('install-agent', payload, limits);
    }

    return [
      'timeout',
      '--kill-after=' + INSTALL_KILL_AFTER,
      timeout,
      'npm',
      'install',
      '--global',
      '--no-fund',
      '--no-audit',
      '--registry=https://' + NPM_REGISTRY,
      '--',
      source.packageName + '@' + source.version,
    ];
  }

  if (source.kind === 'directory-tarball') {
    return guestCommand(
      'install-agent',
      {
        kind: 'directory-tarball',
        url: source.url,
        hash: source.hash,
        digest: source.digest,
        root: source.root,
        launcher: source.launcher,
        target: `/opt/agent-box/${command}-${source.version}`,
        executable: agent.executable,
        guestArch: agent.guestArch,
        requiredFiles: source.requiredFiles,
      },
      limits,
    );
  }

  return guestCommand(
    'install-agent',
    {
      kind: 'tarball',
      url: source.url,
      hash: source.hash,
      digest: source.digest,
      member: source.member,
      executable: agent.executable,
      guestArch: agent.guestArch,
    },
    limits,
  );
};

/**
 * Gives registry installs more time to unpack a dependency tree than a single pinned archive.
 */
const installTimeoutSeconds = (source: AgentInstall): number =>
  source.kind === 'npm-lock' || (source.kind === 'npm' && source.tarball === undefined)
    ? REGISTRY_INSTALL_TIMEOUT_SECONDS
    : INSTALL_TIMEOUT_SECONDS;
