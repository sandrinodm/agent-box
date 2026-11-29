import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { ClaudeRetentionPayload, LinkTranscriptsPayload } from '../types.ts';

/**
 * World-readable, root-writable file mode for Claude Code's managed settings JSON file.
 */
const MANAGED_SETTINGS_MODE = 0o644;

/**
 * Links each configured agent transcript directory below `$HOME` into the box's shared transcript
 * mount, migrating any existing directory contents into the share before creating the symlink.
 *
 * Throws an `Error` if `HOME` is unset or a filesystem operation fails.
 */
export function linkTranscripts(payload: LinkTranscriptsPayload): void {
  const home = process.env.HOME;
  if (home === undefined || home === '') {
    throw new Error('HOME environment variable is not set');
  }

  for (const agent of payload.agents) {
    const target = join(payload.shareDir, agent.name);
    const link = join(home, agent.relativePath);
    mkdirSync(target, { recursive: true });
    mkdirSync(dirname(link), { recursive: true });
    const existing = lstatSync(link, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        if (readlinkSync(link) === target) {
          continue;
        }

        unlinkSync(link);
      } else if (existing.isDirectory()) {
        cpSync(link, target, {
          recursive: true,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        });
        rmSync(link, { recursive: true, force: true });
      } else {
        unlinkSync(link);
      }
    }

    symlinkSync(target, link);
  }
}

/**
 * Writes Claude Code's managed settings retention override atomically with mode `0644` if the
 * target file does not already exist. Existing files are left untouched.
 */
export function writeClaudeRetention(payload: ClaudeRetentionPayload): void {
  if (existsSync(payload.settingsPath)) {
    return;
  }

  mkdirSync(dirname(payload.settingsPath), { recursive: true });
  const tempPath = `${payload.settingsPath}.tmp`;
  const content = `${JSON.stringify({ cleanupPeriodDays: payload.cleanupPeriodDays })}\n`;
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: MANAGED_SETTINGS_MODE });
    chmodSync(tempPath, MANAGED_SETTINGS_MODE);
    renameSync(tempPath, payload.settingsPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}
