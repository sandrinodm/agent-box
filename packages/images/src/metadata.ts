import type { GuestArch } from '@agent-box/host-platform';

import { decodeJson, isRecord } from '@agent-box/agent-api';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ImageError } from './errors.ts';

/**
 * Filename of the published template descriptor inside the image store directory.
 */
const CURRENT_IMAGE = 'current.json';

/**
 * Maximum file size in bytes accepted when reading `current.json` to prevent unbounded reads.
 */
const CURRENT_IMAGE_LIMIT_BYTES = 4 * 1024;

/**
 * Owner-only file mode (`0o600`) applied when staging `current.json` before atomic rename.
 */
const PRIVATE_METADATA = 0o600;

/**
 * The only valid filename prefix and suffix shape for a stored template directory.
 */
export const IMAGE_NAME = /^template-[a-zA-Z0-9]{6}$/u;

/**
 * A SHA-256 digest stored as 64 lowercase hexadecimal characters.
 */
export const IMAGE_DIGEST = /^[a-f0-9]{64}$/u;

/**
 * The current template descriptor written to disk as JSON.
 */
export type ImageMetadata = {
  readonly directory: string;
  readonly digest: string;
  readonly selection: string;
} & ({ readonly version: 1 } | ({ readonly version: 2 } & ArtifactIdentity));

/**
 * The native Linux guest and fingerprint of the base manifest and selected installs.
 */
export type ArtifactIdentity = {
  /**
   * OCI architecture of the guest.
   */
  readonly guestArch: GuestArch;

  /**
   * SHA-256 of the ordered artifact tuple.
   */
  readonly artifactDigest: string;
};

/**
 * Version one predates architecture selection and describes only the ARM64 guest.
 */
export const imageArch = (metadata: ImageMetadata): GuestArch =>
  metadata.version === 1 ? 'arm64' : metadata.guestArch;

/**
 * Publishes the descriptor through an atomic rename. Throws on file errors.
 */
export const publishMetadata = (
  directory: string,
  staging: string,
  metadata: ImageMetadata,
): void => {
  const temporary = join(staging, CURRENT_IMAGE);
  writeFileSync(temporary, JSON.stringify(metadata) + '\n', {
    flag: 'wx',
    mode: PRIVATE_METADATA,
  });
  renameSync(temporary, join(directory, CURRENT_IMAGE));
};

/**
 * Reads the bounded descriptor, returning undefined if absent and throwing if invalid.
 */
export const readMetadata = (directory: string): ImageMetadata | undefined => {
  const path = join(directory, CURRENT_IMAGE);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > CURRENT_IMAGE_LIMIT_BYTES) {
      throw invalidMetadata();
    }

    const data = decodeJson(readFileSync(path, 'utf8'));
    return decodeMetadata(data);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }

    throw invalidMetadata();
  }
};

/**
 * Reports a metadata or pack that cannot be read as a supported image.
 */
export const invalidMetadata = (): Error => {
  return new ImageError('image-invalid', 'Invalid offline template metadata.');
};

/**
 * Narrows an unknown value to a supported version-two guest architecture (`arm64` or `amd64`).
 */
const isSupportedGuestArch = (value: unknown): value is 'arm64' | 'amd64' => {
  return value === 'arm64' || value === 'amd64';
};

/**
 * Validates the shared template directory, pack digest, and selection fields required in every
 * version. Throws `invalidMetadata()` if any field is missing or malformed.
 */
const decodeCommonFields = (data: {
  readonly directory?: unknown;
  readonly digest?: unknown;
  readonly selection?: unknown;
}): Pick<ImageMetadata, 'directory' | 'digest' | 'selection'> => {
  const { directory, digest, selection } = data;
  if (typeof directory !== 'string' || !IMAGE_NAME.test(directory)) {
    throw invalidMetadata();
  }

  if (typeof digest !== 'string' || !IMAGE_DIGEST.test(digest) || typeof selection !== 'string') {
    throw invalidMetadata();
  }

  return { directory, digest, selection };
};

/**
 * Validates raw JSON from `current.json` as a version-one or version-two `ImageMetadata` record.
 * Rejects unknown fields in version two and throws `invalidMetadata()` on any schema violation.
 */
const decodeMetadata = (data: unknown): ImageMetadata => {
  if (!isRecord(data)) {
    throw invalidMetadata();
  }

  const common = decodeCommonFields(data);
  if (data.version === 1 && !('guestArch' in data) && !('artifactDigest' in data)) {
    return { version: 1, ...common };
  }

  const { guestArch, artifactDigest } = data;
  if (
    data.version !== 2 ||
    !isSupportedGuestArch(guestArch) ||
    typeof artifactDigest !== 'string' ||
    !IMAGE_DIGEST.test(artifactDigest) ||
    Object.keys(data).length !== 6
  ) {
    throw invalidMetadata();
  }

  return { version: 2, ...common, guestArch, artifactDigest };
};
