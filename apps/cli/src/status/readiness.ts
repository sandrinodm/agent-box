import type { GuestArch, HostStatus } from '@agent-box/host-platform';
import type { BackendProbe } from '@agent-box/smolvm';

import { hostTarget } from '@agent-box/host-platform';
import { installedAgents, readImageStatus } from '@agent-box/images';
import { existsSync } from 'node:fs';

import type { AuthConfig } from '../auth/config.ts';
import type { AuthStatusDocument } from '../commands/auth/status.ts';
import type { CurrentJson } from '../commands/workspace.ts';
import type { HostRequirements, Requirement } from '../platform/requirements.ts';

import { AGENTS, AGENT_NAMES, requireAgent } from '../agents.ts';
import { readAuthConfig } from '../auth/config.ts';
import { activeAuthEvidence } from '../auth/verification/provider.ts';
import { authStatusJson } from '../commands/auth/status.ts';
import { configPath, homeLayout } from '../home.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';
import { classify } from '../output/errors.ts';

/**
 * The installed base image as its metadata records it. Without an image, `present` is false and the
 * other fields are null or empty.
 */
export type ImageReadiness = {
  /**
   * Architecture of the stored guest.
   */
  guestArch: GuestArch | null;

  /**
   * Publication schema version of the stored descriptor.
   */
  metadataVersion: 1 | 2 | null;

  /**
   * SHA-256 of the reviewed build inputs for a version-two image.
   */
  artifactDigest: string | null;

  /**
   * Whether an image is installed.
   */
  present: boolean;

  /**
   * The template directory name.
   */
  template: string | null;

  /**
   * The built-in agents the image contains.
   */
  agents: Array<string>;

  /**
   * The digest recorded for the pack.
   */
  digest: string | null;
};

/**
 * One built-in agent: whether the image contains it, whether it has a saved sign-in, and its entry
 * from `abx auth status --json`. `ready` means both.
 */
export type AgentReadiness = {
  /**
   * The agent name.
   */
  name: string;

  /**
   * Whether the image contains the agent.
   */
  inImage: boolean;

  /**
   * Whether the agent is in the image and has a saved sign-in.
   */
  ready: boolean;

  /**
   * The agent entry of `abx auth status --json`, verbatim.
   */
  auth: unknown;
};

/**
 * A setup action. Manual steps give instructions in reason and have an empty argv.
 */
export type NextStep = {
  /**
   * The complete command, or an empty list for manual setup.
   */
  argv: Array<string>;

  /**
   * Whether the command prompts or attaches a terminal.
   */
  needsTerminal: boolean;

  /**
   * Why the command is the next step.
   */
  reason: string;
};

/**
 * Everything `abx status` reports. `image` is null when its metadata is damaged, and `workspace` is
 * null when the current folder cannot be a workspace.
 */
export type Readiness = {
  /**
   * Host platform identity, support status, and any compatibility warning for this machine.
   */
  host: HostStatus;

  /**
   * Read-only host prerequisite checks evaluated for this machine, in display order.
   */
  requirements: Array<Requirement>;

  /**
   * The abx home, its layout, and whether it exists.
   */
  home: { path: string; layout: number | null; exists: boolean };

  /**
   * The smolvm check.
   */
  backend: BackendProbe;

  /**
   * The installed image, or null when its metadata is damaged.
   */
  image: ImageReadiness | null;

  /**
   * Every built-in agent.
   */
  agents: Array<AgentReadiness>;

  /**
   * The current workspace, or null when the folder cannot hold boxes.
   */
  workspace: CurrentJson | null;

  /**
   * The commands to run next, in order.
   */
  next: Array<NextStep>;
};

/**
 * Where readiness reads what it cannot read from the home itself: the smolvm probe and the current
 * workspace. Both must not throw.
 */
export type ReadinessSources = {
  /**
   * The home `checkHome` accepted. It may not exist.
   */
  home: string;

  /**
   * Host policy and the results of the read-only system probes.
   */
  platform: HostRequirements;

  /**
   * Reads the current workspace, or returns null.
   */
  workspace: () => CurrentJson | null;
};

/**
 * Reads the image metadata without hashing the pack. Throws `image-invalid` for damaged metadata.
 */
export const readImageReadiness = (home: string): ImageReadiness => {
  const image = readImageStatus(home);
  if (image === undefined) {
    return {
      present: false,
      template: null,
      agents: [],
      digest: null,
      guestArch: null,
      metadataVersion: null,
      artifactDigest: null,
    };
  }

  return {
    present: true,
    guestArch: image.guestArch,
    metadataVersion: image.version,
    artifactDigest: image.artifactDigest,
    template: image.id,
    agents: installedAgents(image.installs, AGENTS, image.guestArch),
    digest: image.digest,
  };
};

/**
 * Gathers readiness from files and one smolvm version probe, and records the host setup summary.
 */
export const readReadiness = (sources: ReadinessSources): Readiness => {
  const { home } = sources;
  const exists = existsSync(home);
  const image = tryImage(home);
  // Verification evidence is keyed by the image, so a damaged image has none to read.
  const config = readAuthConfig(configPath(home));
  const compatible =
    image?.guestArch === sources.platform.host.guestArch &&
    (image.metadataVersion !== 1 || sources.platform.host.os === 'darwin');
  const { host, backend, requirements, install } = sources.platform;
  const evidence =
    compatible && image.template && image.digest
      ? activeAuthEvidence(home, hostTarget(host), () => backend, {
          id: image.template,
          digest: image.digest,
        })
      : undefined;
  const agents = AGENT_NAMES.map((name): AgentReadiness => {
    const inImage = image?.agents.includes(name) ?? false;
    const configured = config.agents.some((entry) => entry.agent === name);
    return {
      name,
      inImage,
      ready: compatible && inImage && configured,
      auth: agentAuth(config, name, evidence),
    };
  });
  const { binary, version, supported, error } = backend;
  const summary: BackendProbe = { binary, version, supported };
  const readiness: Omit<Readiness, 'next'> = {
    home: { path: home, layout: exists ? homeLayout(home) : null, exists },
    host,
    backend: error === undefined ? summary : { ...summary, error },
    requirements,
    image,
    agents,
    workspace: sources.workspace(),
  };
  const installed = image?.present ? 'installed' : 'missing';
  recordDiagnostic({
    event: 'readiness',
    image: image === null ? 'damaged' : installed,
    missingRequirements: requirements
      .filter((item) => item.required && !item.ok)
      .map((item) => item.name),
    workspace: readiness.workspace?.kind ?? 'unavailable',
  });
  return { ...readiness, next: nextSteps(readiness, install) };
};

/**
 * The image readiness, or null when its metadata cannot be read.
 */
const tryImage = (home: string): ImageReadiness | null => {
  try {
    return readImageReadiness(home);
  } catch (error) {
    if (classify(error).code === 'image-invalid') {
      return null;
    }

    throw error;
  }
};

/**
 * Per-agent entry from `abx auth status --json`.
 */
type AgentAuthStatus = AuthStatusDocument['agents'][number];

/**
 * The agent's entry of `abx auth status --json`, or null when it cannot be built for the saved
 * configuration.
 */
const agentAuth = (
  config: AuthConfig,
  name: string,
  evidence: ReturnType<typeof activeAuthEvidence> | undefined,
): AgentAuthStatus | null => {
  try {
    const { agents } = authStatusJson(config, requireAgent(name), evidence);
    return agents.find((entry) => entry.name === name) ?? null;
  } catch {
    return null;
  }
};

/**
 * Setup commands that can run once the host requirements are satisfied.
 */
const nextSteps = (
  readiness: Omit<Readiness, 'next'>,
  install: HostRequirements['install'],
): Array<NextStep> => {
  const { host, backend, image, agents } = readiness;
  if (host.support === 'refuse') {
    return [];
  }

  if (install !== null) {
    return [install];
  }

  if (!backend.supported) {
    return [];
  }

  if (image === null) {
    return [
      {
        argv: ['abx', 'image', 'build', '--rebuild'],
        needsTerminal: false,
        reason: 'The base image metadata is damaged; rebuild the image.',
      },
    ];
  }

  if (!image.present) {
    return [
      {
        argv: ['abx', 'image', 'build'],
        needsTerminal: false,
        reason: 'No base image is installed. Build one with every built-in agent.',
      },
    ];
  }

  if (image.guestArch !== host.guestArch || (image.metadataVersion === 1 && host.os !== 'darwin')) {
    return [
      {
        argv: ['abx', 'image', 'build', '--rebuild'],
        needsTerminal: false,
        reason: 'Build a native template for this host.',
      },
    ];
  }

  const ready = agents.find((agent) => agent.ready);
  const steps: Array<NextStep> = agents
    .filter((agent) => agent.inImage && !agent.ready)
    .map((agent) => ({
      argv: ['abx', 'auth', 'set', agent.name],
      needsTerminal: true,
      reason: `${agent.name} has no saved sign-in. abx auth set prompts on the terminal.`,
    }));
  if (ready !== undefined) {
    steps.unshift({
      argv: ['abx', ready.name],
      needsTerminal: true,
      reason: `Start ${ready.name} in a box for this folder.`,
    });
  }

  return steps;
};
