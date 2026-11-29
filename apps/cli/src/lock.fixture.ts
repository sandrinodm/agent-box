import type { Lock } from './lock.ts';

// Every lock abx owns lives under `<home>/locks/`. The landing lock guards the host repository's
// refs, so it stays in `<git common dir>/abx/`. A marker lock guards a file in the workspace folder,
// so it sits beside the marker: `<git common dir>/abx/` or `<folder>/.abx/`.
const HOME_LOCK = /\/locks\/(?:[\w.-]+\/)*[\w.-]+\.lock$/u;
const REPOSITORY_LOCK = /\/abx\/land\.lock$/u;
const MARKER_LOCK = /\/\.?abx\/workspace\.lock$/u;
const LOCATIONS = [HOME_LOCK, REPOSITORY_LOCK, MARKER_LOCK];

/**
 * Fails a test that takes a lock outside the locations the home layout allows.
 */
export const assertLockLocation = (path: string): void => {
  if (!LOCATIONS.some((location) => location.test(path))) {
    throw new Error(`Lock outside the allowed locations: ${path}`);
  }
};

/**
 * A lock that is always free and checks where each lock would be created.
 */
export const LOCK: Lock = {
  acquire: (path) => {
    assertLockLocation(path);
    return 1;
  },
  release: () => undefined,
};
