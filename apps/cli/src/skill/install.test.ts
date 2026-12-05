import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { agentSkillsDirectory, installSkill, skillFilePath } from './install.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'abx-skill-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('agentSkillsDirectory', () => {
  it('uses the agent home under the user home by default', () => {
    expect(agentSkillsDirectory('claude', {}, '/home/me')).toBe('/home/me/.claude/skills');
    expect(agentSkillsDirectory('codex', {}, '/home/me')).toBe('/home/me/.codex/skills');
  });

  it('follows CLAUDE_CONFIG_DIR and CODEX_HOME, ignoring empty values', () => {
    const env = { CLAUDE_CONFIG_DIR: '/cfg/claude', CODEX_HOME: '' };
    expect(agentSkillsDirectory('claude', env, '/home/me')).toBe('/cfg/claude/skills');
    expect(agentSkillsDirectory('claude', { CLAUDE_CONFIG_DIR: 'rel' }, '/home/me')).toBe(
      join(process.cwd(), 'rel', 'skills'),
    );
    expect(agentSkillsDirectory('codex', env, '/home/me')).toBe('/home/me/.codex/skills');
  });
});

describe('installSkill', () => {
  it('creates, leaves a matching copy alone, and replaces a different one', () => {
    const skills = join(root, 'skills');
    const path = skillFilePath(skills);
    expect(path).toBe(join(skills, 'abx', 'SKILL.md'));

    expect(installSkill(skills, 'v1\n')).toBe('created');
    expect(readFileSync(path, 'utf8')).toBe('v1\n');
    const reference = join(root, 'reference');
    writeFileSync(reference, '', { mode: 0o644 });
    expect(statSync(path).mode & 0o777).toBe(statSync(reference).mode & 0o777);

    expect(installSkill(skills, 'v1\n')).toBe('unchanged');

    writeFileSync(path, 'edited\n');
    expect(installSkill(skills, 'v2\n')).toBe('updated');
    expect(readFileSync(path, 'utf8')).toBe('v2\n');
    expect(readdirSync(join(skills, 'abx'))).toEqual(['SKILL.md']);
  });

  it('keeps the permissions of the copy it replaces', () => {
    const skills = join(root, 'skills');
    installSkill(skills, 'v1\n');
    chmodSync(skillFilePath(skills), 0o600);
    expect(installSkill(skills, 'v2\n')).toBe('updated');
    expect(statSync(skillFilePath(skills)).mode & 0o777).toBe(0o600);
    chmodSync(skillFilePath(skills), 0o666);
    expect(installSkill(skills, 'v3\n')).toBe('updated');
    expect(statSync(skillFilePath(skills)).mode & 0o777).toBe(0o666);
  });

  it('refuses to write through a linked folder or file', () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    const linkedFolder = join(root, 'linked-folder');
    mkdirSync(linkedFolder);
    symlinkSync(elsewhere, join(linkedFolder, 'abx'));
    expect(() => installSkill(linkedFolder, 'v1\n')).toThrow(/is not a directory/);
    expect(readdirSync(elsewhere)).toEqual([]);

    const linkedFile = join(root, 'linked-file');
    mkdirSync(join(linkedFile, 'abx'), { recursive: true });
    writeFileSync(join(elsewhere, 'target'), 'keep\n');
    symlinkSync(join(elsewhere, 'target'), skillFilePath(linkedFile));
    expect(() => installSkill(linkedFile, 'v1\n')).toThrow(/is not a skill file/);
    expect(readFileSync(join(elsewhere, 'target'), 'utf8')).toBe('keep\n');
  });

  it('names the skill file when the folder is not writable', () => {
    const skills = join(root, 'locked');
    installSkill(skills, 'v1\n');
    chmodSync(join(skills, 'abx'), 0o500);
    try {
      expect(() => installSkill(skills, 'v2\n')).toThrow(
        `Could not write ${skillFilePath(skills)}:`,
      );
    } finally {
      chmodSync(join(skills, 'abx'), 0o700);
    }
  });

  it('follows a linked skills directory, as dotfile setups use', () => {
    const real = join(root, 'real-skills');
    mkdirSync(real);
    symlinkSync(real, join(root, 'skills'));
    expect(installSkill(join(root, 'skills'), 'v1\n')).toBe('created');
    expect(readFileSync(join(real, 'abx', 'SKILL.md'), 'utf8')).toBe('v1\n');
  });
});
