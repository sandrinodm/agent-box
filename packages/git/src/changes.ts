import type { GitLocation } from './git-command.ts';

import { git } from './git-command.ts';

/**
 * Matches terminal control, C1, format (`Cf`), and Unicode line-separator characters that must be
 * escaped before rendering Git-authored text, while leaving `\t` and `\n` intact.
 */
const UNSAFE_DISPLAY_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;

/**
 * Matches newlines and tabs in file paths so a crafted path cannot forge additional review rows.
 */
const PATH_WHITESPACE = /[\n\t]/g;

/**
 * Lowercased directory segments whose contents can trigger host tooling, hooks, or CI execution.
 */
const EXECUTABLE_DIRECTORIES = new Set([
  '.abx',
  '.claude',
  '.codex',
  '.github',
  '.husky',
  '.idea',
  '.vscode',
  '.circleci',
  '.buildkite',
]);

/**
 * Lowercased filenames that host editors, Git, build tools, or agents execute or interpret.
 */
const EXECUTABLE_FILES = new Set([
  '.envrc',
  '.mcp.json',
  '.npmrc',
  '.gitattributes',
  '.lfsconfig',
  '.gitmodules',
  '.pre-commit-config.yaml',
  '.pre-commit-config.yml',
  '.gitlab-ci.yml',
  'agents.md',
  'claude.md',
  'package.json',
  'makefile',
  'gnumakefile',
  'justfile',
  'jenkinsfile',
  'bunfig.toml',
  'mise.toml',
  'lefthook.yaml',
  'lefthook.yml',
]);

/**
 * Matches lowercased config filenames whose evaluation executes JavaScript/TypeScript or tool
 * hooks.
 */
const EXECUTABLE_CONFIG = /^(?:\.lintstagedrc|\.yarnrc)|\.config\.(?:js|ts|mjs|cjs|mts|cts)$/;

/**
 * Parses the metadata record of `git diff --raw -z` (`:<old-mode> <new-mode> <old-oid> <new-oid>
 * <status>`).
 */
const RAW_MODES = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([ADMT])$/;

/**
 * Git tree mode string for a regular file with the executable bit set.
 */
const EXECUTABLE_MODE = '100755';

/**
 * A path changed between two Git trees, including its execution classification.
 */
export type ChangedPath = {
  /**
   * Raw repository-relative POSIX path reported by `git diff --raw -z`.
   */
  readonly path: string;

  /**
   * Single-letter Git diff status (`A`, `D`, `M`, or `T`).
   */
  readonly status: string;

  /**
   * True when either side has mode `100755` or the path matches host-executable directories or
   * configs.
   */
  readonly executable: boolean;
};

/**
 * Compare exact tree-ish object IDs without external diff, text conversion, or rename detection.
 */
export const diffBetween = (
  location: GitLocation,
  base: string,
  candidate: string,
  format: ReadonlyArray<string>,
): string =>
  git(location, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--no-renames',
    ...format,
    base,
    candidate,
    '--',
  ]);

/**
 * Escape terminal controls in Git-authored text. Preserve line feeds and tabs.
 */
export const safeDisplay = (value: string): string =>
  value.replaceAll(UNSAFE_DISPLAY_CHARACTER, escapeCharacter);

/**
 * Escape path controls, including line feeds and tabs that could forge review rows.
 */
export const safePathDisplay = (value: string): string =>
  safeDisplay(value).replaceAll(PATH_WHITESPACE, escapeCharacter);

/**
 * Lines added and removed in one changed file. Both are null for a binary file.
 */
export type FileStat = {
  /**
   * The display-safe path of the file.
   */
  readonly path: string;

  /**
   * Lines added, or null for a binary file.
   */
  readonly added: number | null;

  /**
   * Lines removed, or null for a binary file.
   */
  readonly removed: number | null;
};

/**
 * Counts the added and removed lines of each file changed between two commits, with display-safe
 * paths.
 */
export const fileStats = (
  location: GitLocation,
  base: string,
  candidate: string,
): Array<FileStat> => {
  const records = diffBetween(location, base, candidate, ['--numstat', '-z']).split('\0');
  records.pop();
  return records.map((record) => {
    const [added, removed, ...path] = record.split('\t');
    if (added === undefined || removed === undefined || path.length === 0) {
      throw new Error('Git returned an invalid diffstat.');
    }

    return {
      path: safePathDisplay(path.join('\t')),
      added: lineCount(added),
      removed: lineCount(removed),
    };
  });
};

/**
 * Reads a numstat count; `-` marks a binary file.
 */
const lineCount = (value: string): number | null => (value === '-' ? null : Number(value));

/**
 * Read each changed path and detect execution-sensitive content on either side of the change.
 */
export const changedPaths = (
  location: GitLocation,
  base: string,
  candidate: string,
): Array<ChangedPath> => {
  const records = diffBetween(location, base, candidate, ['--raw', '-z']).split('\0');
  records.pop();
  const paths: Array<ChangedPath> = [];
  for (let index = 0; index < records.length; index += 2) {
    const modes = RAW_MODES.exec(records[index] ?? '');
    const status = modes?.[3];
    const path = records[index + 1];
    if (!modes || !path || !status) {
      throw new Error('Git returned an invalid list of changed paths.');
    }

    const executable = modes[1] === EXECUTABLE_MODE || modes[2] === EXECUTABLE_MODE;
    paths.push({ path, status, executable: executable || canExecuteOnHost(path) });
  }

  return paths;
};

/**
 * List execution-sensitive paths from an exact tree delta for review and confirmation.
 */
export const executableChanges = (
  location: GitLocation,
  base: string,
  candidate: string,
): Array<string> =>
  changedPaths(location, base, candidate)
    .filter((change) => change.executable)
    .map((change) => safePathDisplay(change.path));

/**
 * Formats a single unsafe character as a `\u{...}` hex code-point escape for terminal display.
 */
const escapeCharacter = (character: string): string =>
  `\\u{${character.codePointAt(0)?.toString(16)}}`;

/**
 * Reports whether `path` resides in an execution-sensitive directory or names a host-executed
 * config or build file, compared case-insensitively.
 */
const canExecuteOnHost = (path: string): boolean => {
  const folders = path.toLowerCase().split('/');
  const filename = folders.pop() ?? '';
  return (
    folders.some((folder) => EXECUTABLE_DIRECTORIES.has(folder)) ||
    EXECUTABLE_FILES.has(filename) ||
    EXECUTABLE_CONFIG.test(filename)
  );
};
