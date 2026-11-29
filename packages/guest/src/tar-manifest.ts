/**
 * Expected number of whitespace-separated columns in a GNU tar `--verbose --full-time` line.
 */
const EXPECTED_FIELD_COUNT = 6;

/**
 * Exact character length of a standard POSIX mode string (file type plus nine permission bits).
 */
const EXPECTED_MODE_LENGTH = 10;

/**
 * Zero-based column index of the file mode field in a verbose tar manifest line.
 */
const MODE_FIELD_INDEX = 0;

/**
 * Zero-based column index of the archive entry path in a verbose tar manifest line.
 */
const PATH_FIELD_INDEX = 5;

/**
 * Allowlist matching only regular files (`-`) and directories (`d`) with plain `rwx-` bits.
 */
const SAFE_MODE_PATTERN = /^[-d][rwx-]+$/u;

/**
 * Allowlist for individual path segments inside a reviewed directory tarball.
 */
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._@+-]+$/u;

/**
 * Splits tar manifest output into individual lines across Unix or CRLF line endings.
 */
const LINE_SPLIT_PATTERN = /\r?\n/u;

/**
 * Splits a verbose tar manifest line on runs of whitespace.
 */
const FIELD_SPLIT_PATTERN = /\s+/u;

/**
 * Entry kinds permitted inside a directory tarball manifest.
 */
type ManifestEntryKind = 'directory' | 'file';

/**
 * Parsed entry returned for one validated verbose tar manifest line.
 */
type ParsedManifestEntry = {
  /**
   * Normalized entry path with any trailing directory slash stripped.
   */
  readonly path: string;

  /**
   * Whether the entry is a directory or a regular file.
   */
  readonly kind: ManifestEntryKind;
};

/**
 * Validates the verbose GNU tar listing of a directory tarball before extraction.
 *
 * Ensures every entry is a regular file or directory under `expectedRoot`, contains only safe path
 * segments without traversal or duplicates, has no symlinks or special files, and has an explicit
 * parent directory entry in the archive. Throws an `Error` if any line or hierarchy check fails.
 */
export function validateDirectoryTarballManifest(manifestText: string, expectedRoot: string): void {
  const entries = new Map<string, ManifestEntryKind>();
  const lines = manifestText.split(LINE_SPLIT_PATTERN).filter((line) => line !== '');
  for (const line of lines) {
    const parsed = parseManifestLine(line, expectedRoot, entries);
    entries.set(parsed.path, parsed.kind);
  }

  if (entries.get(expectedRoot) !== 'directory') {
    throw new Error(`Archive manifest is missing root directory ${expectedRoot}`);
  }

  for (const entryPath of entries.keys()) {
    if (entryPath === expectedRoot) {
      continue;
    }

    const parent = parentPath(entryPath);
    if (entries.get(parent) !== 'directory') {
      throw new Error(`Archive entry ${entryPath} is missing parent directory ${parent}`);
    }
  }
}

/**
 * Parses and validates one verbose tar listing line against mode, root, duplicate, and segment
 * rules.
 */
function parseManifestLine(
  line: string,
  expectedRoot: string,
  entries: ReadonlyMap<string, ManifestEntryKind>,
): ParsedManifestEntry {
  const fields = line.trim().split(FIELD_SPLIT_PATTERN);
  const mode = fields[MODE_FIELD_INDEX];
  const rawPath = fields[PATH_FIELD_INDEX];
  if (fields.length !== EXPECTED_FIELD_COUNT || mode === undefined || rawPath === undefined) {
    throw new Error(`Malformed archive manifest line: ${line}`);
  }

  if (mode.length !== EXPECTED_MODE_LENGTH || !SAFE_MODE_PATTERN.test(mode)) {
    throw new Error(`Disallowed archive entry mode "${mode}" for ${rawPath}`);
  }

  const isDirectory = mode.startsWith('d');
  const entryPath = isDirectory && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const parts = entryPath.split('/');
  if (parts[0] !== expectedRoot || entries.has(entryPath)) {
    throw new Error(`Unexpected or duplicate archive entry path: ${entryPath}`);
  }

  assertSafeSegments(parts, entryPath);
  return { path: entryPath, kind: isDirectory ? 'directory' : 'file' };
}

/**
 * Verifies every path segment matches the safe character allowlist and is not `.` or `..`.
 */
function assertSafeSegments(parts: ReadonlyArray<string>, entryPath: string): void {
  for (const segment of parts) {
    if (!SAFE_SEGMENT_PATTERN.test(segment) || segment === '.' || segment === '..') {
      throw new Error(`Unsafe archive path segment "${segment}" in ${entryPath}`);
    }
  }
}

/**
 * Returns the parent archive path of `entryPath` by stripping the final `/segment`.
 */
function parentPath(entryPath: string): string {
  const slashIndex = entryPath.lastIndexOf('/');
  return slashIndex === -1 ? entryPath : entryPath.slice(0, slashIndex);
}
