import type { AgentAdapter } from '@agent-box/agent-api';

import { agy } from '@agent-box/agent-agy';
import { claude } from '@agent-box/agent-claude';
import { codex } from '@agent-box/agent-codex';
import { cursor } from '@agent-box/agent-cursor';
import { opencode } from '@agent-box/agent-opencode';
import { pi } from '@agent-box/agent-pi';
import { GUEST_CLI_DIGEST, GUEST_SESSION_DIGEST } from '@agent-box/guest';
import { detectHostTarget } from '@agent-box/host-platform';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { readMetadata } from './metadata.ts';
import { selectRecipe } from './recipe.ts';
import { publishImage, readImage, readReusableImage, stageImage } from './store.ts';

/**
 * Synthetic catalogs exercise cache admission for both native architectures.
 */
const bases = { arm64: 'fixture-arm-child', amd64: 'fixture-amd-child' };
const agent: AgentAdapter = {
  ...opencode,
  install: {
    version: '1.0.0',
    arm64: { kind: 'npm', packageName: 'fixture-agent' },
    amd64: {
      kind: 'npm',
      packageName: 'fixture-agent',
      tarball: { url: 'https://registry.npmjs.org/fixture.tgz', integrity: 'fixture-sri' },
    },
  },
};
const darwin = detectHostTarget('darwin', 'arm64');

/**
 * Codex at the 0.172.0 pin that version-one Darwin packs recorded. No current adapter still matches
 * a legacy pin, so the legacy read path is exercised with this historical one.
 */
const legacyCodex: AgentAdapter = { ...codex, install: { ...codex.install, version: '0.172.0' } };
const amd64 = detectHostTarget('linux', 'x64');
const pack = 'test pack bytes';
const digest = createHash('sha256').update(pack).digest('hex');
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'abx-recipe-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('native image reuse', () => {
  it.each([
    [darwin, '04c714c21b3ad3d55a7b8c55e875460ccef35ce73d358e6f313b8326f3bc45a6'],
    [amd64, 'fb8336d61ec1c642811bbc5200a38958f52c21d426b80271a6b4fb90c14d3ea5'],
  ] as const)(
    'selects the reviewed base and six-agent catalog for $guestArch',
    (target, expected) => {
      const recipe = selectRecipe(target, [agy, claude, codex, cursor, opencode, pi]);
      expect(recipe.artifactDigest).toBe(expected);
      expect(recipe.acceptsLegacy).toBe(false);
    },
  );

  it('reuses each matching native pack and refuses both directions of a cross-architecture read', () => {
    const arm = selectRecipe(darwin, [agent], bases);
    const amd = selectRecipe(amd64, [agent], bases);
    expect(arm.selection).toEqual(amd.selection);
    expect(arm.artifactDigest).not.toEqual(amd.artifactDigest);
    for (const [native, foreign] of [
      [arm, amd],
      [amd, arm],
    ] as const) {
      const image = stageImage(directory);
      writeFileSync(image.executable, 'test executable');
      writeFileSync(image.sidecar, pack);
      publishImage(directory, image, native, digest);
      expect(readMetadata(directory)).toMatchObject({
        version: 2,
        guestArch: native.guestArch,
        artifactDigest: native.artifactDigest,
      });
      expect(() => readReusableImage(directory, foreign)).toThrow('architecture does not match');
      const nativeTarget = native.guestArch === 'arm64' ? darwin : amd64;
      const changedBase = selectRecipe(nativeTarget, [agent], {
        ...bases,
        [native.guestArch]: 'different child manifest',
      });
      expect(() => readReusableImage(directory, changedBase)).toThrow('pinned guest artifacts');
      const changedCli = selectRecipe(nativeTarget, [agent], bases, {
        cli: 'different-cli-digest',
        session: GUEST_SESSION_DIGEST,
      });
      expect(() => readReusableImage(directory, changedCli)).toThrow('pinned guest artifacts');
      const changedSession = selectRecipe(nativeTarget, [agent], bases, {
        cli: GUEST_CLI_DIGEST,
        session: 'different-session-digest',
      });
      expect(() => readReusableImage(directory, changedSession)).toThrow('pinned guest artifacts');
      expect(readReusableImage(directory, native)).toBe(image.sidecar);
    }
  });

  it('selects only the reviewed artifact for the requested guest', () => {
    const different = {
      ...agent,
      install: {
        ...agent.install,
        amd64: {
          kind: 'npm' as const,
          packageName: 'fixture-amd-agent',
          tarball: { url: 'https://registry.npmjs.org/fixture-amd.tgz', integrity: 'fixture-sri' },
        },
      },
    };
    expect(selectRecipe(amd64, [different], bases).selection).toBe('fixture-amd-agent@1.0.0');
    expect(selectRecipe(darwin, [different], bases).selection).toBe('fixture-agent@1.0.0');
  });

  it('requires a reviewed installer even when the architecture has a base', () => {
    const { version, arm64 } = opencode.install;
    const armOnly = { ...opencode, install: { version, arm64 } };
    expect(() => selectRecipe(amd64, [armOnly], bases)).toThrow(
      'No reviewed amd64 installer for opencode',
    );
    expect(() =>
      selectRecipe(
        amd64,
        [{ ...agent, install: { ...agent.install, amd64: agent.install.arm64 } }],
        bases,
      ),
    ).toThrow('No reviewed amd64 installer for opencode');
  });

  it('reads a Darwin legacy pack without writing and rejects a foreign target or changed sidecar', () => {
    const images = join(directory, 'images');
    mkdirSync(images);
    const image = stageImage(images);
    writeFileSync(image.sidecar, pack);
    const recipe = selectRecipe(darwin, [legacyCodex]);
    const path = join(images, 'current.json');
    const bytes =
      JSON.stringify({ version: 1, directory: image.id, selection: recipe.selection, digest }) +
      '\n';
    writeFileSync(path, bytes);
    expect(readImage(directory, [legacyCodex], darwin)).toBe(image.sidecar);
    expect(readReusableImage(images, recipe)).toBe(image.sidecar);
    expect(() => readImage(directory, [legacyCodex], amd64)).toThrow('architecture does not match');
    expect(() => readImage(directory, [legacyCodex], detectHostTarget('linux', 'arm64'))).toThrow(
      'pinned guest artifacts',
    );
    expect(() => readReusableImage(images, selectRecipe(darwin, [legacyCodex], bases))).toThrow(
      'pinned guest artifacts',
    );
    writeFileSync(image.sidecar, 'other contents');
    expect(() => readReusableImage(images, recipe)).toThrow('template digest changed');
    expect(() => readImage(directory, [legacyCodex], darwin)).toThrow('template digest changed');
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
});
