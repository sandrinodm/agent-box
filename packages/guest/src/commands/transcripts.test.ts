import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { linkTranscripts, writeClaudeRetention } from './transcripts.ts';

const MODE_MASK = 0o777;
const MANAGED_SETTINGS_MODE = 0o644;

let workDir: string;
let originalHome: string | undefined;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'abx-transcripts-test-'));
  originalHome = process.env.HOME;
  process.env.HOME = join(workDir, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
});

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }

  rmSync(workDir, { recursive: true, force: true });
});

describe('linkTranscripts', () => {
  it('creates missing targets and symlinks and stays idempotent on repeat runs', () => {
    const shareDir = join(workDir, 'share');
    const payload = {
      shareDir,
      agents: [
        { name: 'claude', relativePath: '.claude/projects' },
        { name: 'codex', relativePath: '.codex/sessions' },
      ],
    };
    linkTranscripts(payload);
    linkTranscripts(payload);

    const claudeLink = join(workDir, 'home/.claude/projects');
    expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(claudeLink)).toBe(join(shareDir, 'claude'));
    expect(statSync(join(shareDir, 'claude')).isDirectory()).toBe(true);
  });

  it('migrates existing directory contents into the share before replacing with a symlink', () => {
    const shareDir = join(workDir, 'share');
    mkdirSync(join(shareDir, 'claude'), { recursive: true });
    writeFileSync(join(shareDir, 'claude/existing.jsonl'), 'from-share\n');

    const localDir = join(workDir, 'home/.claude/projects');
    mkdirSync(join(localDir, 'nested'), { recursive: true });
    writeFileSync(join(localDir, 'nested/session.jsonl'), 'from-home\n');

    linkTranscripts({
      shareDir,
      agents: [{ name: 'claude', relativePath: '.claude/projects' }],
    });

    expect(lstatSync(localDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(localDir)).toBe(join(shareDir, 'claude'));
    expect(readFileSync(join(shareDir, 'claude/existing.jsonl'), 'utf8')).toBe('from-share\n');
    expect(readFileSync(join(shareDir, 'claude/nested/session.jsonl'), 'utf8')).toBe('from-home\n');
  });

  it('replaces regular files and mismatched symlinks with the expected share symlink', () => {
    const shareDir = join(workDir, 'share');
    const fileLink = join(workDir, 'home/.claude/projects');
    mkdirSync(join(workDir, 'home/.claude'), { recursive: true });
    writeFileSync(fileLink, 'stray-file');

    const wrongLink = join(workDir, 'home/.codex/sessions');
    mkdirSync(join(workDir, 'home/.codex'), { recursive: true });
    symlinkSync(join(workDir, 'elsewhere'), wrongLink);

    linkTranscripts({
      shareDir,
      agents: [
        { name: 'claude', relativePath: '.claude/projects' },
        { name: 'codex', relativePath: '.codex/sessions' },
      ],
    });

    expect(readlinkSync(fileLink)).toBe(join(shareDir, 'claude'));
    expect(readlinkSync(wrongLink)).toBe(join(shareDir, 'codex'));
  });
});

describe('writeClaudeRetention', () => {
  it('writes cleanupPeriodDays atomically with mode 0644 and preserves existing files', () => {
    const settingsPath = join(workDir, 'etc/claude-code/managed-settings.json');
    writeClaudeRetention({ settingsPath, cleanupPeriodDays: 36_500 });

    expect(readFileSync(settingsPath, 'utf8')).toBe('{"cleanupPeriodDays":36500}\n');
    expect(statSync(settingsPath).mode & MODE_MASK).toBe(MANAGED_SETTINGS_MODE);

    writeFileSync(settingsPath, '{"custom":true}\n');
    writeClaudeRetention({ settingsPath, cleanupPeriodDays: 99_999 });
    expect(readFileSync(settingsPath, 'utf8')).toBe('{"custom":true}\n');
  });
});
