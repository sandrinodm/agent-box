import { join } from 'node:path';

import type { Lock } from '../../lock.ts';

import { lockPath } from '../../home.ts';
import { withLock } from '../../lock.ts';

/**
 * Matches immutable base template identifiers (`template-` followed by six ASCII alphanumerics).
 */
const TEMPLATE_ID = /^template-[a-zA-Z0-9]{6}$/u;

/**
 * Reports whether a value is the identifier of an immutable base template.
 */
export const isTemplateId = (value: string): boolean => TEMPLATE_ID.test(value);

/**
 * Returns the image directory that holds a template's verification receipts.
 */
export const templateDirectory = (home: string, templateId: string): string =>
  join(home, 'images', templateId);

/**
 * Serializes credential-bound starts, renewals and verification for one immutable template. Throws
 * for a malformed template identifier or when the lock cannot be taken.
 */
export const withTemplateAuthLock = (
  lock: Lock,
  home: string,
  templateId: string,
  action: () => void,
): void => {
  if (!isTemplateId(templateId)) {
    throw new Error('Invalid template identity.');
  }

  withLock(lock, lockPath(home, 'images', `${templateId}.auth.lock`), action);
};

/**
 * Serializes publication of the active image and the final verification check against that image.
 */
export function withImageBuildLock<T>(lock: Lock, home: string, action: () => T): T {
  return withLock(lock, lockPath(home, 'images', 'build.lock'), action);
}
