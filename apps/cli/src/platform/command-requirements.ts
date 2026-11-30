import type { HostTarget } from '@agent-box/host-platform';

import { packHashTool } from '@agent-box/images';

import type { Name } from './install-hints.ts';
import type { Platform, Requirement } from './requirements.ts';

import { CliError } from '../output/cli-error.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';
import { checkTools, distribution } from './requirements.ts';

/**
 * Requirements shared by box commands and wizard machine listings.
 */
const BOX_TOOLS: ReadonlyArray<Name> = ['smolvm', 'KVM', 'sqlite3'];

/**
 * CLI command names that interact with a `smolvm` virtual machine or list boxes.
 */
const VM_COMMANDS = new Set([
  'run',
  'shell',
  'ls',
  'net',
  'stop',
  'rm',
  'diff',
  'land',
  'image build',
  'auth verify',
  'auth refresh',
  'auth revoke',
  '_renew-box',
  'tui',
  'wizard',
]);

/**
 * CLI command names that inspect or modify a Git workspace unless `--scratch` or `--all` is set.
 */
const WORKSPACE_COMMANDS = new Set([
  'run',
  'shell',
  'ls',
  'net',
  'stop',
  'rm',
  'diff',
  'land',
  'workspace',
  'workspace new',
  'workspace link',
  'auth refresh',
  'auth revoke',
]);

/**
 * CLI command names that verify image packs using the platform SHA-256 hash tool.
 */
const HASH_COMMANDS = new Set([
  'run',
  'shell',
  'diff',
  'land',
  'rm',
  'auth verify',
  'image build',
  '_renew-box',
  'auth refresh',
]);

/**
 * Finds the first unavailable dependency for opening a box, if any.
 */
export function missingBoxRequirement(
  requirements: ReadonlyArray<Requirement>,
): Requirement | undefined {
  return requirements.find(({ name, ok }) => !ok && BOX_TOOLS.includes(name));
}

/**
 * Commands which can touch a VM, including listing one in the wizard.
 */
export const usesVm = (command: string): boolean => VM_COMMANDS.has(command);

/**
 * Collects the ordered host dependencies required for a single CLI command and its flags.
 */
function commandTools(
  os: HostTarget['os'],
  command: string,
  options: { scratch?: boolean; all?: boolean; openCodeLogin?: boolean },
): Array<Name> {
  const names: Array<Name> = [];
  if (usesVm(command) && command !== 'wizard' && command !== 'tui') {
    names.push(...BOX_TOOLS);
  }

  if (options.openCodeLogin) {
    names.push('sqlite3');
  }

  if (WORKSPACE_COMMANDS.has(command) && !options.scratch && !options.all) {
    names.push('git');
    if (os === 'linux') {
      names.push('timeout');
    }
  }

  if (HASH_COMMANDS.has(command)) {
    names.push(packHashTool(os));
  }

  if (command === 'land') {
    names.push('mkfifo', 'rm');
  }

  if (command === '_renew-box' || command === 'auth verify') {
    names.push('sleep');
  }

  return names;
}

/**
 * Check dependencies for just the requested operation, before any state writes.
 */
export function requireCommandTools(
  platform: Platform,
  command: string,
  options: { scratch?: boolean; all?: boolean; openCodeLogin?: boolean } = {},
): void {
  const names = commandTools(platform.host.os, command, options);
  if (names.length === 0) {
    return;
  }

  const missing = checkTools(platform, names, distribution(platform)).find((item) => !item.ok);
  if (missing) {
    recordDiagnostic({ event: 'dependency-missing', dependency: missing.name });
    throw new CliError(
      'host-dependency-missing',
      `Host requirement ${missing.name} is unavailable. ${missing.detail}`,
      missing.hint ? { hint: missing.hint } : {},
    );
  }
}
