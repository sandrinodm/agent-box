import type { AgentAdapter } from '@agent-box/agent-api';
import type { GuestArch, HostTarget } from '@agent-box/host-platform';

import { GUEST_CLI_DIGEST, GUEST_SESSION_DIGEST } from '@agent-box/guest';
import { createHash } from 'node:crypto';

import type { InstalledAgent } from './installer.ts';
import type { ArtifactIdentity, ImageMetadata } from './metadata.ts';

import { BASE_IMAGES } from './base.ts';
import { ImageError } from './errors.ts';
import { installIdentity, installSelection } from './installer.ts';

/**
 * Digests of the embedded guest helper binaries installed into every template image.
 */
export type GuestDigests = {
  /**
   * SHA-256 hex digest of the bundled `abx-guest` CLI script.
   */
  readonly cli: string;

  /**
   * SHA-256 hex digest of the `abx-session` POSIX shell wrapper.
   */
  readonly session: string;
};

/**
 * Current embedded guest helper digests baked into newly built template images.
 */
const DEFAULT_GUEST_DIGESTS: GuestDigests = {
  /**
   * Built-in SHA-256 digest of the bundled `abx-guest` CLI script.
   */
  cli: GUEST_CLI_DIGEST,

  /**
   * Built-in SHA-256 digest of the `abx-session` POSIX shell wrapper.
   */
  session: GUEST_SESSION_DIGEST,
};

/**
 * Resolved inputs shared by the builder, pack publisher and cache reader.
 */
export type ImageRecipe = ArtifactIdentity & {
  /**
   * Exact child manifest used for the builder.
   */
  readonly base: string;

  /**
   * Installers ordered by agent ID.
   */
  readonly installed: Array<InstalledAgent>;

  /**
   * Comma-separated install identities used in status and the descriptor.
   */
  readonly selection: string;
};

/**
 * Resolves the native base and every installer before touching the image store.
 */
export function selectRecipe(
  target: HostTarget,
  agents: ReadonlyArray<AgentAdapter>,
  bases: Readonly<Partial<Record<GuestArch, string>>> = BASE_IMAGES,
  guestDigests: GuestDigests = DEFAULT_GUEST_DIGESTS,
): ImageRecipe {
  const { guestArch } = target;
  const base = guestArch === 'other' ? undefined : bases[guestArch];
  if (guestArch === 'other' || base === undefined) {
    throw new ImageError('image-invalid', 'No reviewed Linux base image for ' + guestArch + '.');
  }

  const installed = installSelection(agents, guestArch);
  const pins = installed.map(artifactPin);
  const artifactDigest = hash([guestArch, base, guestDigests.cli, guestDigests.session, ...pins]);
  return {
    base,
    guestArch,
    installed,
    selection: installed.map(installIdentity).join(','),
    artifactDigest,
  };
}

/**
 * Checks the complete recorded identity before using the separately verified pack bytes.
 */
export function checkRecipe(metadata: ImageMetadata, recipe: ImageRecipe): void {
  if (metadata.guestArch !== recipe.guestArch) {
    throw architectureMismatch();
  }

  if (
    metadata.artifactDigest !== recipe.artifactDigest ||
    metadata.selection !== recipe.selection
  ) {
    throw new ImageError(
      'image-changed',
      'The offline template does not match the pinned guest artifacts. Rebuild the image.',
    );
  }
}

/**
 * Signals that a pack cannot run on the native host.
 */
export const architectureMismatch = (): ImageError =>
  new ImageError(
    'image-invalid',
    'Offline template architecture does not match the host guest architecture.',
  );

/**
 * Ordered scalars keep fingerprints stable across JS runtimes and object property order.
 */
function artifactPin({ command, executable, source }: InstalledAgent): string {
  const prefix = [command, executable, source.version, source.kind];
  if (source.kind === 'npm-lock') {
    return hash([...prefix, source.packageName, source.profile]);
  }

  if (source.kind === 'npm') {
    const pin = [...prefix, source.packageName];
    if (source.tarball !== undefined) {
      const { url, integrity, native } = source.tarball;
      pin.push(url, integrity);
      if (native !== undefined) {
        pin.push(
          native.packageName,
          native.url,
          native.integrity,
          native.executable,
          native.launcher,
        );
      }
    }

    return hash(pin);
  }

  const archive = [...prefix, source.host, source.url, source.hash, source.digest];
  if (source.kind === 'tarball') {
    return hash([...archive, source.member]);
  }

  return hash([...archive, source.root, source.launcher, ...source.requiredFiles]);
}

/**
 * SHA-256 of the version-two JSON tuple in UTF-8.
 */
function hash(tuple: ReadonlyArray<string>): string {
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}
