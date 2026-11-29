import type { AgentAdapter } from '@agent-box/agent-api';
import type { HostTarget } from '@agent-box/host-platform';
import type { Smolvm } from '@agent-box/smolvm';

import { detectHostTarget } from '@agent-box/host-platform';
import { rmSync } from 'node:fs';

import type { ImageRecipe } from './recipe.ts';

import { digestFile } from './digest.ts';
import { prepareBuilder, removeMachine, verifyClone } from './image-machine.ts';
import { selectRecipe } from './recipe.ts';
import {
  checkPack,
  prepareImageDirectory,
  publishImage,
  readReusableImage,
  stageImage,
} from './store.ts';

/**
 * Holds the caller's exclusive build lock for a synchronous build and releases it on every exit.
 * The caller chooses where the lock lives.
 */
export type WithBuildLock = <T>(action: () => T) => T;

/**
 * Where to store the image, whether to rebuild an intact matching pack, which agents to install,
 * and the lock that serializes builds.
 */
export type ImageBuild = {
  /**
   * Host identity supplied by the command dispatcher.
   */
  readonly target?: HostTarget | undefined;

  /**
   * Root agent-box state directory whose `images` subdirectory stores staged and published packs.
   */
  readonly home: string;

  /**
   * When true, skips the reusable-image check and always builds a fresh template pack.
   */
  readonly refresh: boolean;

  /**
   * Agent adapters whose pinned installers are baked into the template and verified in clones.
   */
  readonly agents: ReadonlyArray<AgentAdapter>;

  /**
   * Exclusive lock wrapper serializing image builds and cache lookups against concurrent callers.
   */
  readonly withBuildLock: WithBuildLock;

  /**
   * Receives each event the build wants a person to see. The build never prints.
   */
  readonly onProgress: (event: ImageBuildEvent) => void;
};

/**
 * The step a build is starting. Each step ends when the next one starts or the build returns:
 *
 * - `reuse`: an intact image with the same agents already exists and is returned.
 * - `boot-builder`: create and start the networked build machine.
 * - `prepare-base`: install base packages and the guest account.
 * - `install-agent`: install and verify one pinned agent.
 * - `seal`: take the builder offline, restart it to clear caches, then stop it for packing.
 * - `pack`: capture the stopped builder as an image.
 * - `verify-clone`: restore the image offline and verify it; `isolation` is the second clone, which
 *   checks that clones do not share disk writes.
 * - `publish`: make the verified image the current one.
 * - `cleanup`: delete the temporary machines. `afterFailure` is true when the step before it threw,
 *   so that step did not finish.
 */
export type ImageBuildStep =
  | { readonly kind: 'reuse' }
  | { readonly kind: 'boot-builder' }
  | { readonly kind: 'prepare-base' }
  | { readonly kind: 'install-agent'; readonly agent: string; readonly version: string }
  | { readonly kind: 'seal' }
  | { readonly kind: 'pack' }
  | { readonly kind: 'verify-clone'; readonly isolation: boolean }
  | { readonly kind: 'publish' }
  | { readonly kind: 'cleanup'; readonly afterFailure: boolean };

/**
 * Something that happened during a build and does not fail it: a step starting, or `cleanup-failed`
 * when a temporary build machine could not be confirmed deleted. `machine` is its backend name.
 */
export type ImageBuildEvent =
  | ImageBuildStep
  | { readonly kind: 'cleanup-failed'; readonly machine: string };

/**
 * Builds a verified template, or reuses an intact matching pack when refresh is false.
 */
export const buildImage = (backend: Smolvm, build: ImageBuild): string => {
  const { home, refresh, agents, withBuildLock, onProgress } = build;
  const recipe = selectRecipe(build.target ?? detectHostTarget(), agents);
  const directory = prepareImageDirectory(home);
  return withBuildLock(() => {
    if (!refresh) {
      const current = readReusableImage(directory, recipe);
      if (current !== undefined) {
        onProgress({ kind: 'reuse' });
        return current;
      }
    }

    return buildCandidate(backend, { directory, recipe, onProgress });
  });
};

/**
 * Inputs required to build, verify, and publish a single candidate template image.
 */
type Candidate = {
  /**
   * Prepared image store directory where candidate packs are staged and `current.json` is
   * published.
   */
  readonly directory: string;

  /**
   * Inputs shared by both verification clones and the published descriptor.
   */
  readonly recipe: ImageRecipe;

  /**
   * Progress callback forwarded to builder preparation, clone verification, publication, and
   * cleanup.
   */
  readonly onProgress: ImageBuild['onProgress'];
};

/**
 * Stages, builds, packs, verifies across two offline clones, and publishes a candidate template.
 * Always removes temporary build VMs and deletes the staged directory if publication does not
 * complete.
 */
const buildCandidate = (backend: Smolvm, candidate: Candidate): string => {
  const { directory, recipe, onProgress } = candidate;
  const { installed, base, guestArch } = recipe;
  const image = stageImage(directory);
  const builder = image.id + '-builder';
  const first = image.id + '-verify';
  const second = image.id + '-isolation';

  let published = false;
  try {
    prepareBuilder(backend, { name: builder, base, installed, onProgress });
    onProgress({ kind: 'pack' });
    backend.pack(builder, image.executable);

    const pack = image.sidecar;
    const digest = digestFile(pack);
    onProgress({ kind: 'verify-clone', isolation: false });
    checkPack(pack, digest);
    verifyClone(backend, { name: first, pack, guestArch, installed, writeMarker: true });
    onProgress({ kind: 'verify-clone', isolation: true });
    checkPack(pack, digest);
    verifyClone(backend, { name: second, pack, guestArch, installed, writeMarker: false });

    onProgress({ kind: 'publish' });
    publishImage(directory, image, recipe, digest);
    published = true;
    return image.sidecar;
  } finally {
    onProgress({ kind: 'cleanup', afterFailure: !published });
    for (const machine of [second, first, builder]) {
      if (!removeMachine(backend, machine)) {
        onProgress({ kind: 'cleanup-failed', machine });
      }
    }

    if (!published) {
      rmSync(image.directory, { recursive: true, force: true });
    }
  }
};
