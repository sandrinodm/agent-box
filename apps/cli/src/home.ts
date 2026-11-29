import { isRecord, parseJson } from '@agent-box/agent-api';
import { checkStateFilesystem } from '@agent-box/host-platform';
import { escapeOutput } from '@agent-box/smolvm';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CliError } from './output/cli-error.ts';
import { reportLine } from './output/progress.ts';
import { diagnostic } from './output/terminal.ts';
import {
  assertPrivateDirectory,
  GROUP_OR_OTHER_WRITE,
  isMissingFile,
  makePrivateDirectory,
  readPrivateFile,
  writePrivateFile,
} from './private-files.ts';

/**
 * The home layout this binary reads and writes. Any other layout is refused, never migrated.
 */
export const LAYOUT_VERSION = 2;

/**
 * The marker that names the layout of a home. It is checked before any other read or write.
 */
const LAYOUT_FILE = 'layout.json';

/**
 * The exact marker content this binary writes.
 */
const LAYOUT_CONTENT = `${JSON.stringify({ layout: LAYOUT_VERSION })}\n`;

/**
 * Largest accepted marker. A valid one is a few bytes.
 */
const MAX_LAYOUT_BYTES = 256;

/**
 * An interrupted first layout write can leave its exclusive private staging file in the home.
 */
const LAYOUT_STAGE = /^layout\.json\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/u;

/**
 * Holds every lock the home owns. Lock files are created on demand and never renamed or deleted.
 */
const LOCKS_DIRECTORY = 'locks';

/**
 * Holds host login profiles and guest login profiles, outside any mounted directory.
 */
const PROFILES_DIRECTORY = 'profiles';

/**
 * One path component of a lock path. It cannot be empty, `.`, `..` or contain a separator.
 */
const LOCK_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;

/**
 * The user's home directory, which holds the default abx home and any state left by older releases,
 * and where the first creation of the default home reports finding such state. Tests replace both.
 */
export type LegacyNotice = {
  /**
   * The user's home directory. The default abx home is `.abx` inside it.
   */
  userHome: string;

  /**
   * Prints the one-line notice about older state.
   */
  report: (message: string) => void;
};

/**
 * Reads the configured home path without creating it or checking its layout. Throws for a relative
 * `ABX_HOME`.
 */
export const getStateHome = (): string => resolveHome(homedir());

/**
 * Returns the home for a command that writes to it, creating it with a layout marker when it is
 * missing or empty. Throws for a linked, foreign or public home and for a home of another layout.
 */
export const openHome = (notice: LegacyNotice = defaultNotice()): string => {
  const home = resolveHome(notice.userHome);
  if (process.platform === 'linux') {
    checkStateFilesystem(home, process.platform, true);
    assertPrivateDirectory(home, () => unsafeHome(home));
  } else {
    makePrivateDirectory(home, { recursive: true, unsafe: () => unsafeHome(home) });
  }

  if (readLayout(home)) {
    return home;
  }

  if (hasForeignEntries(home)) {
    // Another process may have created the home since the first read.
    if (readLayout(home)) {
      return home;
    }

    throw foreignHome(home);
  }

  writePrivateFile(join(home, LAYOUT_FILE), LAYOUT_CONTENT, { durable: true });
  if (process.env.ABX_HOME === undefined) {
    reportLegacyState(notice);
  }

  return home;
};

/**
 * Returns the home for a command that only reads it. Creates nothing; a missing or empty home is
 * valid. Throws for the same homes `openHome` refuses.
 */
export const checkHome = (): string => {
  const home = getStateHome();
  checkStateFilesystem(home, process.platform);
  try {
    lstatSync(home);
  } catch (error) {
    if (isMissingFile(error)) {
      return home;
    }

    throw unsafeHome(home);
  }

  assertPrivateDirectory(home, () => unsafeHome(home));
  // A second read covers another process that created the home since the first one.
  if (!readLayout(home) && hasForeignEntries(home) && !readLayout(home)) {
    throw foreignHome(home);
  }

  return home;
};

/**
 * The layout of a home that `checkHome` accepted: this binary's layout when the home has its
 * marker, or null for a missing or empty home.
 */
export const homeLayout = (home: string): number | null =>
  readLayout(home) ? LAYOUT_VERSION : null;

/**
 * Returns the path of the only human-edited file in the home.
 */
export const configPath = (home: string): string => join(home, 'config.toml');

/**
 * Returns a lock file path under `<home>/locks`, creating each private parent directory below the
 * home. The home itself must already exist. Lock files are never renamed or deleted.
 */
export const lockPath = (home: string, ...segments: [string, ...Array<string>]): string => {
  for (const segment of segments) {
    if (!LOCK_SEGMENT.test(segment)) {
      throw new Error('Invalid lock path segment.');
    }
  }

  assertPrivateDirectory(home, () => unsafeHome(home));
  let directory = join(home, LOCKS_DIRECTORY);
  makePrivateDirectory(directory);
  for (const segment of segments.slice(0, -1)) {
    directory = join(directory, segment);
    makePrivateDirectory(directory);
  }

  return join(directory, segments.at(-1) ?? '');
};

/**
 * Returns the directory that holds an agent's native host login profiles.
 */
export const hostProfileDirectory = (home: string, agent: string): string =>
  join(home, PROFILES_DIRECTORY, 'host', agent);

/**
 * Returns the directory that holds one guest login profile.
 */
export const guestProfileDirectory = (home: string, agent: string, name: string): string =>
  join(home, PROFILES_DIRECTORY, 'guest', agent, name);

/**
 * Returns `ABX_HOME`, or `.abx` in the given user home when it is unset. Throws for a relative
 * path.
 */
const resolveHome = (userHome: string): string => {
  const home = process.env.ABX_HOME ?? join(userHome, '.abx');
  if (!isAbsolute(home)) {
    throw new Error('ABX_HOME must be an absolute path.');
  }

  return home;
};

/**
 * Reports whether the home has a layout 2 marker. Throws for an unsafe or different marker.
 */
const readLayout = (home: string): boolean => {
  let content: string | undefined;
  try {
    content = readPrivateFile(join(home, LAYOUT_FILE), {
      maxBytes: MAX_LAYOUT_BYTES,
      forbiddenMode: GROUP_OR_OTHER_WRITE,
      singleLink: false,
    });
  } catch {
    throw foreignHome(home);
  }

  if (content === undefined) {
    return false;
  }

  if (!isCurrentLayout(content)) {
    throw foreignHome(home);
  }

  return true;
};

/**
 * Recognize only a private staging file containing a prefix of our layout marker. Another opener
 * may still be writing or renaming it. Leave it to its owner and publish independently.
 */
function hasForeignEntries(home: string): boolean {
  return readdirSync(home).some((name) => {
    if (!LAYOUT_STAGE.test(name)) {
      return true;
    }

    try {
      const staged = readPrivateFile(join(home, name), {
        maxBytes: MAX_LAYOUT_BYTES,
        forbiddenMode: 0o7177,
        singleLink: true,
      });
      return staged !== undefined && !LAYOUT_CONTENT.startsWith(staged);
    } catch {
      return true;
    }
  });
}

/**
 * Reports whether marker content is exactly one `layout` key holding this binary's layout.
 */
const isCurrentLayout = (content: string): boolean => {
  const value = parseJson(content);
  if (!isRecord(value)) {
    return false;
  }

  const keys = Object.keys(value);
  return keys.length === 1 && value.layout === LAYOUT_VERSION;
};

/**
 * Tells the user once that state from an older release is ignored, if any is found.
 */
const reportLegacyState = (notice: LegacyNotice): void => {
  const legacy = [
    join(notice.userHome, '.agent-box'),
    join(notice.userHome, '.config', 'agent-box'),
  ];
  const found = legacy.flatMap((path) => (existsSync(path) ? [escapeOutput(path)] : []));
  if (found.length === 0) {
    return;
  }

  notice.report(
    `Created a new abx home. State from an older release in ${found.join(' and ')} is ignored ` +
      'and can be deleted. Its smolvm machines named abx-* remain until deleted with smolvm.',
  );
};

/**
 * Looks in the real user home and prints the notice to stderr.
 */
const defaultNotice = (): LegacyNotice => ({
  userHome: homedir(),
  report: (message) => {
    if (!reportLine(message)) {
      console.error(diagnostic('Note', message, `abx: ${message}`));
    }
  },
});

/**
 * The refusal for a home without this binary's layout marker.
 */
const foreignHome = (home: string): Error =>
  new CliError(
    'layout-mismatch',
    `${home} is not an abx layout ${LAYOUT_VERSION} home. Point ABX_HOME elsewhere or remove it.`,
  );

/**
 * The refusal for a home that is a link, belongs to someone else or is open to other users.
 */
const unsafeHome = (home: string): Error =>
  new Error(`${home} must be a directory owned by you with no access for other users.`);
