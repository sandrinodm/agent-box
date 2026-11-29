import { randomUUID } from 'node:crypto';

/**
 * Branch names that are too generic to reuse as a default box name and instead fall back to a
 * generated `task-<id>` name.
 */
const DEFAULT_BRANCHES = new Set(['main', 'master']);

/**
 * Matches runs of characters disallowed in a box name so branch slugs collapse them into hyphens.
 */
const INVALID_NAME_CHARACTER = /[^a-z0-9]+/gu;

/**
 * Matches leading or trailing hyphens trimmed from a derived branch slug.
 */
const LEADING_OR_TRAILING_DASH = /^-+|-+$/gu;

/**
 * Maximum length of a box name, shared across Git refs, state paths, and guest socket names.
 */
const MAX_BOX_NAME = 40;

/**
 * Number of UUID prefix characters appended to generated `task-<id>` fallback names.
 */
const SHORT_ID_CHARS = 8;

/**
 * Allowed box name format: starts with a lowercase letter or digit, followed by up to 39 lowercase
 * letters, digits, or hyphens.
 */
const BOX_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/**
 * The ref namespace of local branches.
 */
export const BRANCH_REF_PREFIX = 'refs/heads/';

/**
 * Validates an identifier before using it in a Git ref, path, or guest socket name.
 */
export const validateBoxName = (name: string): string => {
  if (!BOX_NAME_PATTERN.test(name)) {
    throw new Error(
      'Names must start with a lowercase letter or digit. ' +
        'Use up to 40 lowercase letters, digits, or hyphens.',
    );
  }

  return name;
};

/**
 * Derives a box name from a non-default branch or generates a short task name.
 */
export const defaultBoxName = (branch: string | null): string => {
  const shortName = branch?.slice(BRANCH_REF_PREFIX.length) ?? '';
  const slug = shortName
    .toLowerCase()
    .replaceAll(INVALID_NAME_CHARACTER, '-')
    .slice(0, MAX_BOX_NAME);
  const name = slug.replaceAll(LEADING_OR_TRAILING_DASH, '');
  if (name && !DEFAULT_BRANCHES.has(name)) {
    return name;
  }

  return `task-${randomUUID().slice(0, SHORT_ID_CHARS)}`;
};
