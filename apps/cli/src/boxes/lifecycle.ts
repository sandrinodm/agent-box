import type { VerifiedImage } from '@agent-box/images';
import type { MachineStatus, Vm } from '@agent-box/smolvm';

import { resolveCredentialEnvironment } from '@agent-box/auth';
import { checkPack, readVerifiedImage } from '@agent-box/images';
import { machineNetwork } from '@agent-box/network';
import { escapeOutput } from '@agent-box/smolvm';

import type { CreateOptions } from './creation-plan.ts';
import type { BoxContext } from './host.ts';
import type { Box } from './state.ts';

import { AGENTS } from '../agents.ts';
import { resolveHostProfile } from '../auth/host-login/profiles.ts';
import { withTemplateAuthLock } from '../auth/verification/template-lock.ts';
import { GUEST_WORK_DIR } from '../guest.ts';
import { CliError } from '../output/cli-error.ts';
import { step } from '../output/progress.ts';
import { boxCommand } from './command-hint.ts';
import { checkFixedOptions, planBox } from './creation-plan.ts';
import { verifiedBoxBindings } from './credentials/box-credentials.ts';
import { openGuestProfile } from './credentials/guest-profile.ts';
import { recordPassStore, recordRenewal } from './credentials/renewal-status.ts';
import { scheduleRenewal } from './credentials/schedule-renewal.ts';
import { seedRepository } from './git.ts';
import {
  assertStartable,
  boxLabels,
  checkedBox,
  inspectBox,
  machineName,
  missingMachine,
} from './machine.ts';
import { clearStaleBoxDirectories, readBox, requireBox, writeBox } from './state.ts';
import {
  boxMounts,
  createTranscriptStore,
  ensureTranscriptStore,
  finishPendingTranscriptSetup,
  linkGuestTranscripts,
  markTranscriptSetupPending,
} from './transcripts.ts';

/**
 * Machine label set to `'true'` once initial workspace seeding and transcript linking succeed,
 * allowing crash recovery to distinguish finished machines from half-initialized ones.
 */
const READY_LABEL = 'agent-box.ready';

/**
 * Running Git-backed box handle paired with the host base commit recorded at creation time.
 */
export type OpenedGitBox = {
  /**
   * Host Git commit SHA the box was seeded from.
   */
  base: string;

  /**
   * Running VM handle for the box.
   */
  vm: Vm;
};

/**
 * Opens a Git-backed box after verifying its recorded base commit.
 */
export const openGitBox = (ctx: BoxContext, name: string): OpenedGitBox => {
  const saved = requireBox(ctx.home, ctx.workspaceId, name);
  checkWorkspaceKind(ctx, saved);
  const base = requireBase(saved);
  const { vm } = openSavedBox(ctx, saved);
  return { base, vm };
};

/**
 * Opens or creates a box after its caller locks the name.
 */
export const openOrCreateBox = (
  ctx: BoxContext,
  name: string,
  options: CreateOptions,
): { box: Box; vm: Vm } => {
  const existing = readBox(ctx.home, ctx.workspaceId, name);
  if (existing) {
    checkWorkspaceKind(ctx, existing);
    checkFixedOptions(existing, options);
    if (existing.ready) {
      return openSavedBox(ctx, existing);
    }

    return recoverBox(ctx, existing);
  }

  assertNoOrphan(ctx, name);
  return createBox(ctx, name, options);
};

/**
 * Rejects a box whose base does not match its workspace: a Git box has a base commit and a scratch
 * box has none.
 */
const checkWorkspaceKind = (ctx: BoxContext, box: Box): void => {
  if ((box.base === null) !== (ctx.kind === 'scratch')) {
    throw new CliError(
      'workspace-conflict',
      `Box ${escapeOutput(box.name)} does not belong to this kind of workspace. ` +
        'The machine disk was preserved.',
    );
  }
};

/**
 * Verifies an existing ready box, ensures its machine is running, and schedules credential renewal.
 * Rejects boxes with a pending credential revocation or incomplete creation state.
 */
const openSavedBox = (ctx: BoxContext, saved: Box) => {
  if (saved.revoking) {
    throw new Error('Finish the pending credential revocation before opening this box.');
  }

  const { box, status } = inspectBox(ctx.backend, saved);
  if (!box.ready) {
    throw incompleteBox(box);
  }

  if (!saved.ready) {
    writeBox(ctx.home, box);
  }

  const vm = ctx.backend.machine(machineName(box));
  ensureRunning(ctx, vm, box, status);

  scheduleRenewal(ctx, box);
  return { box, vm };
};

/**
 * Creates a box in the order that keeps every crash recoverable: the box directory and its
 * `transcripts/`, then a durable `box.json`, then the machine. A directory of the same name left
 * without `box.json` by an earlier crash is cleared first.
 */
const createBox = (ctx: BoxContext, name: string, options: CreateOptions): { box: Box; vm: Vm } => {
  const { box: planned, template } = planBox(ctx, name, options);
  clearStaleBoxDirectories(ctx.home, ctx.workspaceId, name);
  const box = createTranscriptStore(ctx.home, planned);
  writeBox(ctx.home, box);
  return createMachine(ctx, box, template);
};

/**
 * Resumes creation of a box whose host state was persisted with `ready: false`. Recreates the
 * machine if it was never created (provided the template still matches), or finishes seeding an
 * existing machine.
 */
const recoverBox = (ctx: BoxContext, saved: Box): { box: Box; vm: Vm } => {
  const name = machineName(saved);
  const status = ctx.backend.status(name);
  if (!status) {
    assertNoOrphan(ctx, saved.name);
    const template = readVerifiedImage(ctx.home, AGENTS, ctx.target);
    if (saved.template !== template.id) {
      throw missingMachine(saved);
    }

    return createMachine(ctx, saved, template);
  }

  const box = checkedBox(ctx.backend, saved, status);
  if (box.ready) {
    return openSavedBox(ctx, saved);
  }

  const vm = ctx.backend.machine(name);
  ensureRunning(ctx, vm, box, status);

  return finishBox(ctx, box, vm);
};

/**
 * Refuses to create a new machine when smolvm already holds an unreferenced machine labeled for the
 * same workspace and box name, preserving its disk.
 */
const assertNoOrphan = (ctx: BoxContext, name: string): void => {
  const orphan = ctx.backend
    .list()
    .find(
      (status) =>
        status.labels['agent-box.workspace'] === ctx.workspaceId &&
        status.labels['agent-box.box'] === name,
    );
  if (orphan) {
    const machine = escapeOutput(orphan.name);
    throw new Error(
      `Machine ${machine} has missing host state for ${name}. Its disk was preserved.`,
    );
  }
};

/**
 * Verifies the template pack, creates and starts the smolvm machine with the box's labels, network
 * policy, and transcript mount, then completes guest initialization.
 */
const createMachine = (
  ctx: BoxContext,
  box: Box,
  template: VerifiedImage,
): { box: Box; vm: Vm } => {
  const name = machineName(box);
  ensureTranscriptStore(ctx.home, box);
  step(`Create ${box.name} from the base image`);
  checkPack(template.path, template.digest);
  ctx.backend.create(name, {
    source: { from: template.path },
    labels: boxLabels(box),
    network: machineNetwork(box.network, box.bindings),
    mounts: boxMounts(box),
  });
  const vm = ctx.backend.machine(name);
  const { status } = inspectBox(ctx.backend, box);
  ensureRunning(ctx, vm, box, status);
  return finishBox(ctx, box, vm);
};

/**
 * Completes first-time initialization of a running machine: verifies `/work` is empty, links guest
 * transcripts, seeds the Git task branch when applicable, marks the machine and state ready, and
 * schedules renewal.
 */
const finishBox = (ctx: BoxContext, box: Box, vm: Vm) => {
  inspectBox(ctx.backend, box);
  assertEmptyWorkDirectory(vm, box);
  linkGuestTranscripts(vm, box);

  if (ctx.repo !== null) {
    step('Copy the repository into the box');
    seedRepository(vm, { ...ctx.repo, base: requireBase(box) }, box.name);
  }

  ctx.backend.setLabel(machineName(box), READY_LABEL, 'true');

  const ready = { ...box, ready: true };
  writeBox(ctx.home, ready);
  scheduleRenewal(ctx, ready);
  return { box: ready, vm };
};

/**
 * Verifies `/work` exists, is writable, and contains no files before seeding so recovery never
 * overwrites existing guest work.
 */
const assertEmptyWorkDirectory = (vm: Vm, box: Box): void => {
  if (vm.exec(['test', '-w', GUEST_WORK_DIR]).code !== 0) {
    throw new Error('The template does not provide a writable /work directory for the agent.');
  }

  const contents = vm.exec([
    'find',
    `${GUEST_WORK_DIR}/.`,
    '-mindepth',
    '1',
    '-maxdepth',
    '1',
    '-print',
    '-quit',
  ]);
  if (contents.code !== 0 || contents.stdout !== '') {
    const name = machineName(box);
    throw new Error(
      `Box ${box.name} has an unverified /work directory. Inspect ${name} with smolvm. ` +
        'Its disk was preserved.',
    );
  }
};

/**
 * Returns the box's recorded Git base commit SHA, throwing `not-git` for scratch boxes.
 */
const requireBase = (box: Box): string => {
  if (box.base === null) {
    throw new CliError('not-git', 'This box has no Git base commit.');
  }

  return box.base;
};

/**
 * Starts the machine if it is not already running, coordinating shared guest login profile leases
 * when `box.loginProfile` is set.
 */
const ensureRunning = (ctx: BoxContext, vm: Vm, box: Box, status: MachineStatus): void => {
  const running = status.state === 'running';
  if (running) {
    ensureTranscriptStore(ctx.home, box, false);
  }

  /**
   * Starts the VM and verifies its live policy before touching the guest transcript share.
   */
  const startVerified = (): void => {
    startBox(ctx, vm, box, status);
    inspectBox(ctx.backend, box);
    finishPendingTranscriptSetup(ctx.home, vm, box);
  };

  /**
   * Retries unfinished setup on a verified VM and leaves ordinary running sessions alone.
   */
  const resumeStart = (): void => finishPendingTranscriptSetup(ctx.home, vm, box);

  if (box.loginProfile) {
    openGuestProfile(ctx, { box, vm, running, startVerified, resumeStart });
  } else if (running) {
    resumeStart();
  } else {
    startVerified();
  }
};

/**
 * Starts a stopped or created machine, acquiring the template auth lock when credential bindings
 * must be resolved into the machine's startup environment.
 */
const startBox = (ctx: BoxContext, vm: Vm, box: Box, status: MachineStatus): void => {
  step(`Start ${box.name}`);
  assertStartable(status);
  ensureTranscriptStore(ctx.home, box);
  if (box.bindings.length === 0) {
    markTranscriptSetupPending(ctx.home, box);
    vm.start();
    return;
  }

  withTemplateAuthLock(ctx.lock, ctx.home, box.template, () => startCredentialBox(ctx, vm, box));
};

/**
 * Resolves verified credential bindings and host-managed login tokens under the template auth lock,
 * records renewal/pass-store metadata, and starts the VM with the resulting environment.
 */
const startCredentialBox = (ctx: BoxContext, vm: Vm, box: Box): void => {
  const { status } = inspectBox(ctx.backend, box);
  assertStartable(status);

  const bindings = verifiedBoxBindings(ctx, box);
  const env = resolveCredentialEnvironment(bindings, {
    resolveHostToken: (reference) => {
      const grant = resolveHostProfile({ ...ctx, ...reference });
      recordRenewal(ctx, box, reference.client, { state: 'pending', expiresAt: grant.expiresAt });
      return grant.token;
    },
  });
  for (const binding of bindings) {
    if (binding.reference.kind === 'pass') {
      recordPassStore(ctx, box, binding.agent);
    }
  }

  markTranscriptSetupPending(ctx.home, box);
  vm.start(env);
};

/**
 * Builds the `box-incomplete` error pointing the user to retry creation via `abx shell`.
 */
const incompleteBox = (box: Box): Error => {
  const name = machineName(box);
  const command = boxCommand(box, 'shell');
  return new CliError(
    'box-incomplete',
    `Creation of ${name} is incomplete. Run ${command} to retry an empty workspace.`,
  );
};
