import { bindsCredential, decodeJson, isRecord } from '@agent-box/agent-api';
import { PINNED_BACKEND } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

import { selectRecipe } from '../../../packages/images/src/recipe.ts';
import { getAgent } from '../src/agents.ts';
import { authReceipt, writeReceipt } from '../src/auth/verification/receipt.ts';
import { SMOLVM, TARGET } from './host.ts';

const BINARY = join(import.meta.dirname, '../../../build/abx');
const TEMPLATE = 'template-Check1';

describe('compiled auth status', () => {
  it('reads the same scoped evidence as the TypeScript verifier and detects a changed pack', () => {
    const agent = getAgent('codex')!;
    const mode = agent.authModes.filter(bindsCredential).find((entry) => entry.mode === 'device')!;
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'abx-status-test-')));
    const launcher = join(home, 'smolvm');
    const images = join(home, 'images');
    const pack = join(images, TEMPLATE, 'base.smolmachine');
    const content = 'synthetic template';
    const digest = createHash('sha256').update(content).digest('hex');
    const backend = TARGET.os === 'linux' ? SMOLVM : launcher;
    const status = (args: Array<string> = [], engine = backend) => {
      const result = spawnSync(BINARY, ['auth', 'status', 'codex', ...args], {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          ABX_HOME: home,
          ABX_SMOLVM: engine,
          ABX_SMOLVM_STATE_DIR: join(home, 'state'),
          PATH: '/usr/bin:/bin',
        },
      });
      expect(result.status).toBe(0);
      return result.stdout.toString();
    };
    try {
      // A home with content must carry the layout marker, or abx refuses it as foreign.
      writeFileSync(join(home, 'layout.json'), '{"layout":2}\n', { mode: 0o600 });
      writeFileSync(launcher, '#!/bin/sh\necho "smolvm 1.37.7"\n', { mode: 0o700 });
      mkdirSync(join(images, TEMPLATE), { recursive: true });
      writeFileSync(pack, content);
      const recipe = selectRecipe(TARGET, [agent]);
      writeFileSync(
        join(images, 'current.json'),
        JSON.stringify(
          TARGET.os === 'linux'
            ? {
                version: 2,
                directory: TEMPLATE,
                digest,
                selection: recipe.selection,
                guestArch: recipe.guestArch,
                artifactDigest: recipe.artifactDigest,
              }
            : { version: 1, directory: TEMPLATE, digest, selection: '@openai/codex@0.172.0' },
        ),
      );
      writeReceipt(
        authReceipt({ home, backend: { identity: PINNED_BACKEND } }, TEMPLATE, agent, mode),
        digest,
      );
      expect(status()).toContain('codex openai device verified');
      const json = decodeJson(status(['--json']));
      if (!isRecord(json) || !Array.isArray(json.agents)) {
        throw new Error('Expected auth status JSON object with an agents array.');
      }

      const agents = json.agents.filter(isRecord);
      expect(json.github).toBeNull();
      expect(agents).toHaveLength(json.agents.length);
      expect(agents.map((entry) => entry.name)).toEqual(['codex']);
      expect(agents[0]?.modes).toContainEqual(
        expect.objectContaining({
          provider: 'openai',
          mode: 'device',
          access: 'masked',
          status: 'verified',
          configured: false,
        }),
      );
      expect(status()).toContain('codex openai api-key unverified');
      writeFileSync(pack, 'changed template');
      expect(status()).toContain('codex openai device unverified');
      writeFileSync(pack, content);
      writeFileSync(launcher, '#!/bin/sh\necho "smolvm 1.38.0"\n');
      expect(status([], launcher)).toContain('codex openai device unverified');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
