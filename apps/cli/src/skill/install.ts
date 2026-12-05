import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Coding agents whose personal skill directory abx knows.
 */
export const SKILL_AGENTS = ['claude', 'codex'] as const;

/**
 * A coding agent that reads skills from a known personal directory.
 */
export type SkillAgent = (typeof SKILL_AGENTS)[number];

/**
 * Folder name of the skill inside a skills directory, matching the skill's `name`.
 */
const SKILL_FOLDER = 'abx';

/**
 * File name every agent reads a skill from.
 */
const SKILL_FILE = 'SKILL.md';

/**
 * Mode of a new skill file: read by the agent, not executed, and not secret.
 */
const SKILL_FILE_MODE = 0o644;

/**
 * Permission bits kept from an installed copy when it is replaced.
 */
const PERMISSION_BITS = 0o777;

/**
 * An installed copy larger than this is not a skill abx wrote, and is not read.
 */
const MAX_SKILL_BYTES = 1024 * 1024;

/**
 * What installing did to one skill file.
 */
export type SkillInstallResult = 'created' | 'updated' | 'unchanged';

/**
 * Returns the absolute personal skills directory of an agent: `$CLAUDE_CONFIG_DIR/skills` or
 * `~/.claude/skills` for Claude Code, `$CODEX_HOME/skills` or `~/.codex/skills` for Codex. A
 * relative variable resolves against the current directory.
 */
export const agentSkillsDirectory = (
  agent: SkillAgent,
  env: NodeJS.ProcessEnv,
  userHome: string,
): string => {
  const [variable, folder] =
    agent === 'claude' ? ['CLAUDE_CONFIG_DIR', '.claude'] : ['CODEX_HOME', '.codex'];
  const configured = env[variable];
  const root = configured === undefined || configured === '' ? join(userHome, folder) : configured;
  return resolve(root, 'skills');
};

/**
 * The skill file installed under a skills directory.
 */
export const skillFilePath = (skillsDirectory: string): string =>
  join(skillsDirectory, SKILL_FOLDER, SKILL_FILE);

/**
 * Writes the skill to `<skillsDirectory>/abx/SKILL.md`, replacing an older copy atomically and
 * keeping its permissions. The folder belongs to abx, so a copy that differs is replaced; one that
 * matches is left untouched. Throws when `abx` or `SKILL.md` is a symbolic link or not a plain
 * directory or file, so the install never writes through a link.
 */
export const installSkill = (skillsDirectory: string, content: string): SkillInstallResult => {
  const folder = join(skillsDirectory, SKILL_FOLDER);
  const path = join(folder, SKILL_FILE);
  mkdirSync(skillsDirectory, { recursive: true });
  ensureFolder(folder);
  const current = readCurrent(path);
  if (current?.content === content) {
    return 'unchanged';
  }

  const temporary = join(folder, `.${SKILL_FILE}.${randomUUID()}.tmp`);
  let descriptor: number;
  try {
    descriptor = openSync(temporary, 'wx', SKILL_FILE_MODE);
  } catch (error) {
    throw writeError(path, error);
  }

  try {
    try {
      // A replaced copy keeps its exact mode, which the umask would otherwise narrow.
      if (current !== undefined) {
        fchmodSync(descriptor, current.mode);
      }

      writeFileSync(descriptor, content, 'utf8');
    } finally {
      closeSync(descriptor);
    }

    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw writeError(path, error);
  }

  return current === undefined ? 'created' : 'updated';
};

/**
 * Names the skill file, not the temporary file beside it, when writing fails.
 */
const writeError = (path: string, error: unknown): Error =>
  new Error(`Could not write ${path}: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });

/**
 * Creates the skill folder, or checks that the existing entry is a real directory.
 */
const ensureFolder = (folder: string): void => {
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  if (entry === undefined) {
    mkdirSync(folder);
  } else if (!entry.isDirectory()) {
    throw new Error(`${folder} is not a directory; move it away and install again.`);
  }
};

/**
 * The installed skill's text and permissions, or undefined when there is none.
 */
const readCurrent = (path: string): { content: string; mode: number } | undefined => {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    return undefined;
  }

  if (!entry.isFile() || entry.size > MAX_SKILL_BYTES) {
    throw new Error(`${path} is not a skill file abx installed; move it away and install again.`);
  }

  return { content: readFileSync(path, 'utf8'), mode: entry.mode & PERMISSION_BITS };
};
