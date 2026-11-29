import type { AgentAdapter } from '@agent-box/agent-api';
import type { GuestArch, HostTarget } from '@agent-box/host-platform';

import { GUEST_CLI_DIGEST, GUEST_SESSION_DIGEST } from '@agent-box/guest';
import { createHash } from 'node:crypto';

import type { InstalledAgent } from './installer.ts';
import type { ArtifactIdentity, ImageMetadata } from './metadata.ts';

import { BASE_IMAGES } from './base.ts';
import { ImageError } from './errors.ts';
import { installIdentity, installSelection } from './installer.ts';
import { imageArch } from './metadata.ts';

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
   * Comma-separated install identities used in status and legacy descriptors.
   */
  readonly selection: string;

  /**
   * Whether this target and these pins can consume a historical descriptor.
   */
  readonly acceptsLegacy: boolean;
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
  const acceptsLegacy =
    target.os === 'darwin' &&
    guestArch === 'arm64' &&
    hash([base]) === LEGACY_BASE &&
    pins.every((pin) => LEGACY_INSTALLS.has(pin));
  return {
    base,
    guestArch,
    installed,
    selection: installed.map(installIdentity).join(','),
    artifactDigest,
    acceptsLegacy,
  };
}

/**
 * Checks the complete recorded identity before using the separately verified pack bytes.
 */
export function checkRecipe(metadata: ImageMetadata, recipe: ImageRecipe): void {
  if (imageArch(metadata) !== recipe.guestArch) {
    throw architectureMismatch();
  }

  const matching =
    metadata.version === 1
      ? recipe.acceptsLegacy
      : metadata.artifactDigest === recipe.artifactDigest;
  if (!matching || metadata.selection !== recipe.selection) {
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

/**
 * Frozen fingerprints of the base and installers that wrote version one. That format omitted the
 * URL, archive layout, executable path and base digest.
 */
const LEGACY_BASE = '224accff1fbc670fb62ebc4bbc8261095ac7171f61331f3ad1c4cae64addc10c';

/**
 * Historical artifactPin results are independent of the current adapter catalog.
 */
const LEGACY_INSTALLS = new Set([
  '4cf58ab849c215f1b228c8286381a701de75335e866080137c08d25169250833', // Claude
  '4cbfbe5ebe9dc9c3238c5c1e4dd4df1374a56d63ccc3be70ee49be9b2997d86b', // Codex
  '4c0f6ba20c22ca57d0f3e0bc7f3bb257a57e4db0aeb2f05f42cf46a07380569a', // OpenCode
  'aba8fb5bf100fcd830cdabd327681e6946fac2ec0ec90fbcd265e83049229b4e', // Pi
  'fa4331b5b92d70068cfcd727f017fcde19b7470cebd2a68cb4dce2ec09b532e1', // Antigravity
  '0e156cbc49da03c274abae22761af7b3be56ac292bc972280c246befe30d5108', // Cursor
]);
