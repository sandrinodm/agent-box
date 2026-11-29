import type { AgentTranscriptLink } from '@agent-box/guest';
import type { MachineMount, Vm } from '@agent-box/smolvm';

import { GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand } from '@agent-box/guest';
import { escapeOutput } from '@agent-box/smolvm';
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import type { Box, PlannedBox } from './state.ts';

import { getAgent } from '../agents.ts';
import { GUEST_AGENT_USER, GUEST_ROOT_USER, GUEST_TRANSCRIPTS_DIR } from '../guest.ts';
import {
  assertPrivateDirectory,
  isExistingFile,
  PRIVATE_DIRECTORY_MODE,
  syncDirectory,
  writePrivateFile,
} from '../private-files.ts';
import { boxDirectory, claimBoxDirectory } from './state.ts';

/**
 * The directory inside a box directory that is shared with the guest. The host creates, checks and
 * renames it, and never writes or follows anything below it.
 */
const TRANSCRIPTS_DIRECTORY = 'transcripts';

/**
 * Survives an interruption between starting a machine and linking its guest transcript share.
 */
const TRANSCRIPT_SETUP_PENDING = 'transcript-setup.pending';

/**
 * Claude Code deletes transcripts older than `cleanupPeriodDays` (30 by default) when it starts.
 * Through the share that would delete the host copy, so boxes raise the period in managed settings,
 * which the agent account cannot change. An existing file is left alone.
 */
const CLAUDE_MANAGED_SETTINGS = '/etc/claude-code/managed-settings.json';

/**
 * Transcript retention period in days (~100 years) written to Claude Code managed settings so it
 * never prunes host-shared transcripts.
 */
const CLAUDE_RETENTION_DAYS = 36_500;

/**
 * Returns the host directory shared with one box's guest: `transcripts/` inside the box directory.
 * The box directory name carries the box id, so a later box that reuses the name never shares an
 * earlier box's history.
 */
export const transcriptRoot = (
  home: string,
  box: Pick<Box, 'workspaceId' | 'name' | 'id'>,
): string => join(boxDirectory(home, box), TRANSCRIPTS_DIRECTORY);

/**
 * Creates a new box's directory and its `transcripts/` directory, both private, and returns the box
 * with the canonical path of `transcripts/`. The box id changes when its directory name is already
 * used. Runs before the box state is written and before the machine exists.
 */
export const createTranscriptStore = (home: string, planned: PlannedBox): Box => {
  const box = claimBoxDirectory(home, planned);
  const transcripts = join(realpathSync(home), relative(home, transcriptRoot(home, box)));
  const stored = { ...box, transcripts };
  ensureTranscriptStore(home, stored);
  return stored;
};

/**
 * The mounts a box's machine must have: exactly its transcript share.
 */
export const boxMounts = (box: Box): Array<MachineMount> => [
  { host: box.transcripts, guest: GUEST_TRANSCRIPTS_DIR },
];

/**
 * Durably marks transcript setup pending before starting a box. Throws if host state cannot be
 * written, so the caller does not start a machine it cannot recover after an interruption.
 */
export const markTranscriptSetupPending = (home: string, box: Box): void => {
  const path = join(boxDirectory(home, box), TRANSCRIPT_SETUP_PENDING);
  writePrivateFile(path, '', { durable: true });
};

/**
 * Links transcripts in a verified running VM only when setup is pending. Throws on failure and
 * keeps the marker so the next open can retry. The caller holds the box lock.
 */
export const finishPendingTranscriptSetup = (home: string, vm: Vm, box: Box): void => {
  const directory = boxDirectory(home, box);
  const path = join(directory, TRANSCRIPT_SETUP_PENDING);
  if (lstatSync(path, { throwIfNoEntry: false })) {
    linkGuestTranscripts(vm, box);
    rmSync(path, { force: true });
    syncDirectory(directory);
  }
};

/**
 * Recreates a missing transcript share before a start, since smolvm refuses to start a machine
 * whose mount source is gone. Throws when the recorded path is not the canonical `transcripts/` of
 * the box's own directory, when that directory is missing, or when the path is not a private
 * directory of this user. Never creates the box directory itself.
 */
export const ensureTranscriptStore = (home: string, box: Box, recreate = true): void => {
  const directory = box.transcripts;
  /**
   * Builds the ownership and mode error reported when the transcript directory or its parent fails
   * safety checks.
   */
  const unsafe = (): Error =>
    new Error(
      `The transcript directory of box ${escapeOutput(box.name)} must be a directory you own ` +
        `with mode 0700 at ${escapeOutput(directory)}.`,
    );
  if (directory !== canonicalTranscriptRoot(home, box)) {
    throw unsafe();
  }

  assertPrivateDirectory(dirname(directory), unsafe);
  if (recreate) {
    try {
      mkdirSync(directory, { mode: PRIVATE_DIRECTORY_MODE });
    } catch (error) {
      if (!isExistingFile(error)) {
        throw error;
      }
    }
  }

  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (
    !info?.isDirectory() ||
    (info.mode & 0o7777) !== PRIVATE_DIRECTORY_MODE ||
    info.uid !== process.getuid?.() ||
    realpathSync(directory) !== directory
  ) {
    throw unsafe();
  }
};

/**
 * Returns the canonical `transcripts/` path of a box's existing directory, or undefined when the
 * box directory is missing.
 */
const canonicalTranscriptRoot = (home: string, box: Box): string | undefined => {
  try {
    const path = join(realpathSync(home), relative(home, transcriptRoot(home, box)));
    return realpathSync(dirname(path)) === dirname(path) ? path : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Hands the share to the agent account and links each granted agent's transcript directory into it.
 * Idempotent, so it runs after every start: a recreated host directory loses the guest ownership.
 */
export const linkGuestTranscripts = (vm: Vm, box: Box): void => {
  const agents: Array<AgentTranscriptLink> = box.agents.flatMap((name) => {
    const relativePath = getAgent(name)?.transcripts;
    return relativePath === undefined ? [] : [{ name, relativePath }];
  });
  const prepared = [
    vm.exec(['chown', '-h', GUEST_AGENT_USER, GUEST_TRANSCRIPTS_DIR], { user: GUEST_ROOT_USER }),
    ...(box.agents.includes('claude') ? [raiseClaudeRetention(vm)] : []),
    vm.exec(
      guestCommand(
        'link-transcripts',
        { shareDir: GUEST_TRANSCRIPTS_DIR, agents },
        { timeout: '30s' },
      ),
      {
        env: { HOME: GUEST_HOME },
        cwd: GUEST_HOME,
      },
    ),
  ];
  if (prepared.some((result) => result.code !== 0)) {
    throw new Error(`Could not link agent transcripts into the share of box ${box.name}.`);
  }
};

/**
 * Writes Claude Code's managed settings as root in the guest to extend `cleanupPeriodDays` without
 * overwriting an existing managed settings file.
 */
const raiseClaudeRetention = (vm: Vm): ReturnType<Vm['exec']> => {
  return vm.exec(
    guestCommand(
      'claude-retention',
      { settingsPath: CLAUDE_MANAGED_SETTINGS, cleanupPeriodDays: CLAUDE_RETENTION_DAYS },
      { timeout: '10s' },
    ),
    { user: GUEST_ROOT_USER },
  );
};
