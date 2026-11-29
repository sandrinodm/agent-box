/**
 * The lowercase UUID form of every workspace and box identity.
 */
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/**
 * Whether a workspace is a Git repository or a folder used without Git.
 */
export type WorkspaceKind = 'git' | 'scratch';

/**
 * Accepts only a lowercase UUID.
 */
export const isUuid = (value: unknown): value is string => {
  return typeof value === 'string' && UUID_PATTERN.test(value);
};

/**
 * Returns the first hex digits of a UUID, ignoring its dashes.
 */
export const hexPrefix = (id: string, length: number): string =>
  id.replaceAll('-', '').slice(0, length);
