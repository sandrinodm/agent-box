import type { AgentAdapter } from '@agent-box/agent-api';
import type { BackendProbe } from '@agent-box/smolvm';

import { codex } from '@agent-box/agent-codex';
import { cursor } from '@agent-box/agent-cursor';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { writeAuthConfig } from '../auth/config.ts';
import { configPath, openHome } from '../home.ts';
import { fixturePlatform } from '../platform/platform.fixture.ts';
import { inspectRequirements } from '../platform/requirements.ts';
import { readReadiness } from './readiness.ts';

const ARM64_ARTIFACT = '0ecb546d89742ba9ba5af5b847e187e6ab424b8fc18574dbba88f4fc600ba4f9';

const HOSTS = [
  {
    system: 'darwin',
    binary: '/opt/homebrew/bin/smolvm',
    metadata: {
      version: 2,
      guestArch: 'arm64',
      artifactDigest: ARM64_ARTIFACT,
    },
    installHint: 'smolvm 1.38.2',
    artifactDigest: ARM64_ARTIFACT,
  },
  {
    system: 'linux',
    binary: '/home/fixture/.local/bin/smolvm',
    installHint: 'smolvm-1.38.2-linux-arm64.tar.gz',
    metadata: {
      version: 2,
      guestArch: 'arm64',
      artifactDigest: ARM64_ARTIFACT,
    },
    artifactDigest: ARM64_ARTIFACT,
  },
];

let root: string;
let home: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.ABX_HOME;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-readiness-')));
  home = join(root, 'abx-home');
  process.env.ABX_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.ABX_HOME;
  } else {
    process.env.ABX_HOME = originalHome;
  }

  rmSync(root, { recursive: true, force: true });
});

const identity = (agent: AgentAdapter): string =>
  agent.install.arm64.kind === 'npm'
    ? `${agent.install.arm64.packageName}@1.0.0`
    : `${agent.id}@1.0.0:sha256-x`;

const codexIdentity = (): string => identity(codex);

describe.each(HOSTS)(
  'readReadiness on $system',
  ({ system, binary, metadata, artifactDigest, installHint }) => {
    const readiness = (
      backend: BackendProbe = { binary, version: 'smolvm 1.38.2', supported: true },
    ) =>
      readReadiness({
        home,
        platform: inspectRequirements(
          fixturePlatform(system, 'arm64', 501, { backend: () => backend }),
        ),
        workspace: () => null,
      });

    const installImage = (selection: string): void => {
      openHome();
      mkdirSync(join(home, 'images'), { mode: 0o700 });
      const image = {
        ...metadata,
        directory: 'template-abc123',
        digest: 'c'.repeat(64),
        selection,
      };
      writeFileSync(join(home, 'images', 'current.json'), JSON.stringify(image), { mode: 0o600 });
    };

    it('reports an empty home without creating it and suggests building an image', () => {
      const result = readiness();
      expect(result.home).toEqual({ path: home, layout: null, exists: false });
      expect(result.image).toEqual({
        present: false,
        guestArch: null,
        metadataVersion: null,
        artifactDigest: null,
        template: null,
        agents: [],
        digest: null,
      });
      expect(result.agents.every((agent) => !agent.inImage && !agent.ready)).toBe(true);
      expect(result.next).toEqual([
        {
          argv: ['abx', 'image', 'build'],
          needsTerminal: false,
          reason: expect.stringContaining('No base image'),
        },
      ]);
      expect(readdirSync(root)).toEqual([]);
    });

    it('suggests signing in to the agents of an image that has no saved sign-in', () => {
      installImage(codexIdentity());
      const result = readiness();
      expect(result.home.layout).toBe(2);
      expect(result.image).toEqual({
        present: true,
        guestArch: 'arm64',
        metadataVersion: metadata.version,
        artifactDigest,
        template: 'template-abc123',
        agents: ['codex'],
        digest: 'c'.repeat(64),
      });
      expect(result.agents.find((agent) => agent.name === 'codex')).toMatchObject({
        inImage: true,
        ready: false,
        auth: { name: 'codex', configured: null },
      });
      expect(result.next).toEqual([
        { argv: ['abx', 'auth', 'set', 'codex'], needsTerminal: true, reason: expect.any(String) },
      ]);
    });

    it('reports a ready agent and suggests starting it', () => {
      installImage(identity(cursor));
      writeAuthConfig(
        {
          agents: [{ agent: 'cursor', provider: 'cursor', mode: 'login', from: 'native://guest' }],
          github: [],
          connectors: [],
        },
        configPath(home),
      );
      const result = readiness();
      expect(result.image?.agents).toEqual(['cursor']);
      expect(result.agents.find((agent) => agent.name === 'cursor')).toMatchObject({
        inImage: true,
        ready: true,
      });
      expect(result.next).toEqual([
        { argv: ['abx', 'cursor'], needsTerminal: true, reason: expect.any(String) },
      ]);
    });

    it('stays ready when the auth status entry of a saved login cannot be built', () => {
      installImage(codexIdentity());
      writeAuthConfig(
        {
          agents: [{ agent: 'codex', provider: 'openai', mode: 'device', from: 'native://guest' }],
          github: [],
          connectors: [],
        },
        configPath(home),
      );
      const codexEntry = readiness().agents.find((agent) => agent.name === 'codex');
      expect(codexEntry).toMatchObject({ inImage: true, ready: true });
    });

    it('suggests installing the pinned release when smolvm is unsupported', () => {
      const backend = {
        binary: '/usr/local/bin/smolvm',
        version: 'smolvm 0.9.0',
        supported: false,
        error: 'Expected smolvm 1.38.2. Found smolvm 0.9.0.',
      };
      const result = readiness(backend);
      expect(result.backend).toEqual(backend);
      expect(result.next).toEqual([
        { argv: [], needsTerminal: false, reason: expect.stringContaining(installHint) },
      ]);
    });

    it('reports damaged image metadata as a null image and suggests a rebuild', () => {
      installImage('x');
      writeFileSync(join(home, 'images', 'current.json'), '{');
      const result = readiness();
      expect(result.image).toBeNull();
      expect(result.next[0]?.argv).toEqual(['abx', 'image', 'build', '--rebuild']);
    });
  },
);
