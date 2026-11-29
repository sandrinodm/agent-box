import type { GuestArch } from '@agent-box/host-platform';
import type { NetworkPolicy } from '@agent-box/network';
import type { MachineState, Smolvm, Vm } from '@agent-box/smolvm';

import { GUEST_HOME } from '@agent-box/agent-api';
import {
  GUEST_CLI_DIGEST,
  GUEST_CLI_PATH,
  GUEST_CLI_SOURCE,
  GUEST_SESSION_DIGEST,
  GUEST_SESSION_PATH,
  GUEST_SESSION_SCRIPT,
  guestCommand,
} from '@agent-box/guest';
import { machineNetwork, networkPolicy, verifyNetwork } from '@agent-box/network';
import { SMALL_MACHINE_SIZE } from '@agent-box/smolvm';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ImageBuildEvent } from './build.ts';
import type { InstalledAgent } from './installer.ts';

import { CLEAN_BASE, NPM_REGISTRY, PREPARE_BASE } from './base.ts';
import { runGuest } from './guest.ts';
import { buildHosts, installAgent, verifyAgent } from './installer.ts';

/**
 * Machine label key marking VMs created by image builds so verification and cleanup only touch
 * owned VMs.
 */
const VM_LABEL = 'agent-box.image-build';

/**
 * Network policy with all guest egress disabled, enforced when sealing the builder and verifying
 * clones.
 */
const OFFLINE = networkPolicy('off', []);

/**
 * Guest file path touched in the first verification clone and checked absent in the second to prove
 * disk isolation.
 */
const VERIFIER_MARKER = '/work/.abx-template-probe';

/**
 * Temp directory prefix on the host when staging guest helper scripts before copying into the VM.
 */
const GUEST_STAGE_PREFIX = 'abx-guest-stage-';

/**
 * Maximum runtime allowed for verifying a restored template clone.
 */
const VERIFY_TIMEOUT = '30s';

/**
 * The build machine's name, the agents to install, and where to report each step.
 */
export type BuilderPreparation = {
  /**
   * OCI child manifest for this native guest.
   */
  readonly base: string;

  /**
   * Backend VM name for the temporary builder machine, also recorded under `VM_LABEL`.
   */
  readonly name: string;

  /**
   * Ordered pinned agent installers to install and version-verify inside the builder.
   */
  readonly installed: Array<InstalledAgent>;

  /**
   * Callback notified as builder boot, base setup, each agent install, and sealing begin.
   */
  readonly onProgress: (event: ImageBuildEvent) => void;
};

/**
 * Prepares a build VM and leaves it stopped with networking disabled for packing.
 */
export const prepareBuilder = (backend: Smolvm, preparation: BuilderPreparation): void => {
  const { name, installed, onProgress } = preparation;
  onProgress({ kind: 'boot-builder' });
  const policy = networkPolicy('restricted', buildHosts(installed));
  backend.create(name, {
    source: { image: preparation.base },
    size: SMALL_MACHINE_SIZE,
    labels: { [VM_LABEL]: name },
    network: machineNetwork(policy),
  });
  verifyImageMachine(backend, name, ['created', 'stopped'], policy);

  const builder = backend.machine(name);
  builder.start();
  verifyImageMachine(backend, name, ['running'], policy);
  onProgress({ kind: 'prepare-base' });
  runGuest(
    builder,
    ['sh', '-ec', PREPARE_BASE, 'abx-prepare', GUEST_HOME],
    'prepare the guest account and base packages',
  );
  installGuestHelpers(builder);
  for (const agent of installed) {
    onProgress({ kind: 'install-agent', agent: agent.command, version: agent.source.version });
    installAgent(builder, agent);
    verifyAgent(builder, agent);
  }

  onProgress({ kind: 'seal' });
  builder.stop();
  verifyImageMachine(backend, name, ['stopped'], policy);
  backend.disableNetwork(name, 'reset-allow-list');
  // The reset leaves networking enabled with no allowed host patterns. Never boot in this state.
  verifyImageMachine(backend, name, ['stopped'], { mode: 'restricted', hosts: [] });
  backend.disableNetwork(name, 'no-net');
  verifyImageMachine(backend, name, ['stopped'], OFFLINE);

  builder.start();
  verifyImageMachine(backend, name, ['running'], OFFLINE);
  runGuest(builder, ['sh', '-ec', CLEAN_BASE], 'clear guest package caches');
  builder.stop();
  verifyImageMachine(backend, name, ['stopped'], OFFLINE);
};

/**
 * Which machine to restore from which pack, which agents to verify, and whether to mark its disk so
 * a later clone can detect shared writes.
 */
export type CloneVerification = {
  /**
   * Architecture expected from the restored Debian guest.
   */
  readonly guestArch: GuestArch;

  /**
   * Backend VM name for the temporary offline verification clone.
   */
  readonly name: string;

  /**
   * Host path to the packed `.smolmachine` sidecar image to restore offline.
   */
  readonly pack: string;

  /**
   * Pinned agents whose `--version` output is checked inside the restored offline clone.
   */
  readonly installed: Array<InstalledAgent>;

  /**
   * When true, creates `VERIFIER_MARKER` after verification so a subsequent clone can confirm
   * isolated disks.
   */
  readonly writeMarker: boolean;
};

/**
 * Verifies a restored offline clone, optionally marking its disk to detect shared writes.
 */
export const verifyClone = (backend: Smolvm, verification: CloneVerification): void => {
  const { name, pack, installed, writeMarker } = verification;
  backend.create(name, {
    source: { from: pack },
    size: SMALL_MACHINE_SIZE,
    labels: { [VM_LABEL]: name },
    network: machineNetwork(OFFLINE),
  });
  verifyImageMachine(backend, name, ['created', 'stopped'], OFFLINE);

  const clone = backend.machine(name);
  clone.start();
  verifyImageMachine(backend, name, ['running'], OFFLINE);
  runGuest(
    clone,
    guestCommand(
      'verify-guest',
      {
        home: GUEST_HOME,
        guestArch: verification.guestArch,
        markerPath: VERIFIER_MARKER,
        blockedHost: NPM_REGISTRY,
        cliPath: GUEST_CLI_PATH,
        cliDigest: GUEST_CLI_DIGEST,
        sessionPath: GUEST_SESSION_PATH,
        sessionDigest: GUEST_SESSION_DIGEST,
      },
      { timeout: VERIFY_TIMEOUT },
    ),
    'verify restored guest identity, disk and network',
    { user: 'agent' },
  );
  for (const agent of installed) {
    verifyAgent(clone, agent);
  }

  if (writeMarker) {
    runGuest(clone, ['touch', VERIFIER_MARKER], 'write isolated disk marker', { user: 'agent' });
  }

  clone.stop();
  verifyImageMachine(backend, name, ['stopped'], OFFLINE);
};

/**
 * Removes a machine only when the build owns it. Returns false when the backend failed, so the
 * machine may still exist.
 */
export const removeMachine = (backend: Smolvm, name: string): boolean => {
  try {
    const status = backend.status(name);
    if (!status) {
      return true;
    }

    if (status.name !== name || status.labels[VM_LABEL] !== name) {
      return false;
    }

    backend.delete(name);

    return true;
  } catch {
    return false;
  }
};

/**
 * Status or isolation evidence failed verification during an image build.
 */
class ImagePolicyMismatch extends Error {
  /**
   * Stable failure code exposed by the image command.
   */
  readonly code = 'policy-mismatch';
}

/**
 * Copies the bundled guest CLI and session wrapper into the builder VM as root-owned executables.
 */
const installGuestHelpers = (builder: Vm): void => {
  const stagingDir = mkdtempSync(join(tmpdir(), GUEST_STAGE_PREFIX));
  try {
    const cliFile = join(stagingDir, 'abx-guest');
    const sessionFile = join(stagingDir, 'abx-session');
    writeFileSync(cliFile, GUEST_CLI_SOURCE, 'utf8');
    writeFileSync(sessionFile, GUEST_SESSION_SCRIPT, 'utf8');
    builder.copyTo(cliFile, GUEST_CLI_PATH);
    builder.copyTo(sessionFile, GUEST_SESSION_PATH);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  runGuest(
    builder,
    ['chown', '0:0', GUEST_CLI_PATH, GUEST_SESSION_PATH],
    'set ownership on guest helper scripts',
  );
  runGuest(
    builder,
    ['chmod', '0755', GUEST_CLI_PATH, GUEST_SESSION_PATH],
    'set permissions on guest helper scripts',
  );
};

/**
 * Checks the expected lifecycle state before selecting the evidence required for that state.
 */
const verifyImageMachine = (
  backend: Smolvm,
  name: string,
  states: ReadonlyArray<MachineState>,
  policy: NetworkPolicy,
): void => {
  try {
    const status = backend.status(name);
    if (!status || status.name !== name || status.labels[VM_LABEL] !== name) {
      throw new Error('Could not verify ownership of a template build machine.');
    }

    if (!states.includes(status.state)) {
      throw new Error('Expected the image machine to be ' + states.join(' or ') + '.');
    }

    verifyNetwork(backend, status, { policy, bindings: [], mounts: [] });
  } catch (error) {
    throw new ImagePolicyMismatch(
      error instanceof Error ? error.message : 'Could not verify image machine policy.',
    );
  }
};
