import type { AgentAdapter } from '@agent-box/agent-api';
import type { GuestArch, HostTarget } from '@agent-box/host-platform';

import { detectHostTarget } from '@agent-box/host-platform';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { ImageMetadata } from './metadata.ts';
import type { ImageRecipe } from './recipe.ts';

import { matchesDigest } from './digest.ts';
import { ImageError } from './errors.ts';
import { identityName, installedAgents, parseSelection } from './installer.ts';
import { IMAGE_DIGEST, IMAGE_NAME, imageArch, publishMetadata, readMetadata } from './metadata.ts';
import { architectureMismatch, checkRecipe, selectRecipe } from './recipe.ts';

/**
 * Owner-only permission bits applied when creating the local image store directory.
 */
const PRIVATE_DIRECTORY = 0o700;

/**
 * Owner read-only permission bits applied to a published `.smolmachine` pack to guard against
 * accidental mutation.
 */
const READ_ONLY_IMAGE = 0o400;

/**
 * Paths assigned to a candidate before its verified pack becomes the current image.
 */
export type ImageCandidate = {
  /**
   * Absolute path to the unique `template-*` staging directory inside the image store.
   */
  readonly directory: string;

  /**
   * Directory basename (`template-*`) recorded in metadata to identify this build.
   */
  readonly id: string;

  /**
   * Temporary executable stub written by `smolvm pack` and removed before publication.
   */
  readonly executable: string;

  /**
   * Absolute path to the staged `base.smolmachine` sidecar archive.
   */
  readonly sidecar: string;
};

/**
 * Digest-pinned template identity used to scope credential verification evidence.
 */
export type VerifiedImage = {
  /**
   * Template directory name (`template-*`) recorded in the image store metadata.
   */
  readonly id: string;

  /**
   * Absolute path to the verified `base.smolmachine` pack on disk.
   */
  readonly path: string;

  /**
   * Lowercase hex SHA-256 digest confirmed against the pack bytes on disk.
   */
  readonly digest: string;
};

/**
 * Returns the current pack after checking the integrity of the local offline sidecar.
 */
export const readImage = (
  home: string,
  catalog: ReadonlyArray<AgentAdapter>,
  target?: HostTarget,
): string => {
  return readVerifiedImage(home, catalog, target).path;
};

/**
 * Loads the current image descriptor and verifies its SHA-256 digest.
 */
export const readVerifiedImage = (
  home: string,
  catalog: ReadonlyArray<AgentAdapter>,
  target = detectHostTarget(),
): VerifiedImage => {
  const directory = imagesDirectory(home);
  const metadata = readMetadata(directory);
  if (metadata === undefined) {
    throw new ImageError('image-missing', 'No offline base template is installed.');
  }

  if (imageArch(metadata) !== target.guestArch) {
    throw architectureMismatch();
  }

  const names = installedAgents(parseSelection(metadata.selection), catalog, imageArch(metadata));
  const recipe = selectRecipe(
    target,
    catalog.filter((agent) => names.includes(agent.id)),
  );
  checkRecipe(metadata, recipe);
  const path = verifyDigest(directory, metadata);
  return { id: metadata.directory, path, digest: metadata.digest };
};

/**
 * Denies use of verification evidence when its original sidecar has changed.
 */
export const matchesImageDigest = (home: string, id: string, digest: string): boolean => {
  if (!IMAGE_NAME.test(id) || !IMAGE_DIGEST.test(digest)) {
    return false;
  }

  const path = packPath(join(imagesDirectory(home), id));
  return matchesDigest(path, digest);
};

/**
 * Reads the selected template ID for status output without accessing a backend.
 */
export const currentImageId = (home: string): string | undefined => {
  return readMetadata(imagesDirectory(home))?.directory;
};

/**
 * The current image as its metadata records it, without verifying the pack. `installs` holds the
 * install identity of each agent, such as `@openai/codex@1.2.3`.
 */
export type ImageStatus = {
  /**
   * Metadata schema on disk.
   */
  readonly version: 1 | 2;

  /**
   * Native guest architecture, including historical ARM64.
   */
  readonly guestArch: GuestArch;

  /**
   * Fingerprint of the reviewed inputs, when recorded.
   */
  readonly artifactDigest: string | null;

  /**
   * The template directory name, such as `template-abc123`.
   */
  readonly id: string;

  /**
   * The SHA-256 digest recorded for the pack.
   */
  readonly digest: string;

  /**
   * The install identity of each agent in the image.
   */
  readonly installs: ReadonlyArray<string>;
};

/**
 * Reads the current image from its metadata alone, without hashing the pack. Returns undefined when
 * no image is installed and throws `image-invalid` for damaged metadata.
 */
export const readImageStatus = (home: string): ImageStatus | undefined => {
  const metadata = readMetadata(imagesDirectory(home));
  if (metadata === undefined) {
    return undefined;
  }

  return {
    version: metadata.version,
    guestArch: imageArch(metadata),
    artifactDigest: metadata.version === 2 ? metadata.artifactDigest : null,
    id: metadata.directory,
    digest: metadata.digest,
    installs: parseSelection(metadata.selection),
  };
};

/**
 * Creates the image store directory if needed and returns its path.
 */
export const prepareImageDirectory = (home: string): string => {
  const directory = imagesDirectory(home);
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY });
  return directory;
};

/**
 * Returns a matching verified pack if one is current. Throws on invalid metadata or digest.
 */
export const readReusableImage = (directory: string, recipe: ImageRecipe): string | undefined => {
  const current = readMetadata(directory);
  if (current === undefined) {
    return undefined;
  }

  if (imageArch(current) !== recipe.guestArch) {
    throw architectureMismatch();
  }

  // A different set of agents requests a new build. A pin change for the same set needs a rebuild.
  const previousNames = parseSelection(current.selection).map(identityName);
  const requestedNames = parseSelection(recipe.selection).map(identityName);
  if (
    previousNames.length !== requestedNames.length ||
    previousNames.some((name, index) => name !== requestedNames[index])
  ) {
    return undefined;
  }

  checkRecipe(current, recipe);
  return verifyDigest(directory, current);
};

/**
 * Reserves a unique staging directory and its pack paths. Throws if it cannot stage a pack.
 */
export const stageImage = (directory: string): ImageCandidate => {
  const staging = mkdtempSync(join(directory, 'template-'));
  return {
    directory: staging,
    id: basename(staging),
    executable: join(staging, 'base'),
    sidecar: packPath(staging),
  };
};

/**
 * Pins the staged pack digest before making it current. Throws if publication fails.
 */
export const publishImage = (
  directory: string,
  image: ImageCandidate,
  recipe: ImageRecipe,
  digest: string,
): void => {
  rmSync(image.executable);
  chmodSync(image.sidecar, READ_ONLY_IMAGE);
  const metadata: ImageMetadata = {
    directory: image.id,
    digest,
    selection: recipe.selection,
    version: 2,
    guestArch: recipe.guestArch,
    artifactDigest: recipe.artifactDigest,
  };
  verifyDigest(directory, metadata);
  publishMetadata(directory, image.directory, metadata);
};

/**
 * Resolves the pack path for `metadata` under `directory` and verifies its SHA-256 digest, throwing
 * `image-changed` if the sidecar bytes do not match.
 */
const verifyDigest = (directory: string, metadata: ImageMetadata): string => {
  const path = packPath(join(directory, metadata.directory));
  checkPack(path, metadata.digest);

  return path;
};

/**
 * Checks the exact sidecar bytes before cloning or publishing an image.
 */
export const checkPack = (path: string, digest: string): void => {
  if (!matchesDigest(path, digest)) {
    throw new ImageError('image-changed', 'The offline template digest changed.');
  }
};

/**
 * Returns the root directory inside the agent-box home where staged and published templates live.
 */
const imagesDirectory = (home: string): string => {
  return join(home, 'images');
};

/**
 * Returns the sidecar archive path inside a template staging or published directory.
 */
const packPath = (staging: string): string => {
  return join(staging, 'base.smolmachine');
};
