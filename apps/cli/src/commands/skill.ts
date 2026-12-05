import { escapeOutput } from '@agent-box/smolvm';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import type { ClassifiedError } from '../output/errors.ts';
import type { SkillAgent, SkillInstallResult } from '../skill/install.ts';
import type { Command } from './command.ts';

import { ABX_SKILL } from '../generated/skill.gen.ts';
import { classify, formatError } from '../output/errors.ts';
import { diagnostic } from '../output/terminal.ts';
import {
  agentSkillsDirectory,
  installSkill,
  SKILL_AGENTS,
  skillFilePath,
} from '../skill/install.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Selects the coding agent whose personal skills directory receives the skill.
 */
const AGENT = '--agent';

/**
 * Installs into an explicit skills directory instead of an agent's default one.
 */
const DIR = '--dir';

/**
 * Synopsis of `abx skill install`, reused in usage errors.
 */
const INSTALL_USAGE = `abx skill install [${AGENT} AGENT]... [${DIR} DIR] [--json]`;

/**
 * One skill file `abx skill install --json` wrote or found current.
 */
type InstalledJson = {
  /**
   * The agent whose directory was used, or null for --dir.
   */
  agent: SkillAgent | null;

  /**
   * The absolute path of the skill file.
   */
  path: string;

  /**
   * Whether the file was created, replaced, or already current.
   */
  result: SkillInstallResult;
};

/**
 * A skill file `abx skill install` could not write, with its classified error.
 */
type FailedJson = {
  /**
   * The agent whose directory was used, or null for --dir.
   */
  agent: SkillAgent | null;

  /**
   * The absolute path of the skill file.
   */
  path: string;

  /**
   * Why the file could not be written.
   */
  error: ClassifiedError;
};

/**
 * Writes the skill into coding agents' personal skills directories.
 */
const installCommand: Command = {
  /**
   * Subcommand verb invoked as `abx skill install`.
   */
  name: 'install',

  /**
   * One-line description rendered in `abx help skill install`.
   */
  summary: 'Install the abx skill for Claude Code, Codex, or any skills directory.',

  /**
   * Invocation synopsis with agent selection, an explicit directory, and JSON output.
   */
  usage: [INSTALL_USAGE],

  /**
   * Flags choosing where the skill goes and how the result is printed.
   */
  flags: [
    flag(AGENT, 'Install into this agent’s personal skills directory.', {
      choices: SKILL_AGENTS,
      repeatable: true,
      default: 'claude',
    }),
    flag(DIR, 'Install into DIR/abx/SKILL.md instead, for any agent that reads skills.', {
      value: 'DIR',
    }),
    JSON_FLAG,
  ],

  /**
   * Never requires an interactive TTY.
   */
  terminal: 'never',

  /**
   * The result of skill install --json.
   */
  json: {
    description:
      'Each skill file written, and each that could not be. "agent" is null for --dir. ' +
      '"result" is "unchanged" when the file already matched this version of abx. With a ' +
      'failure, the document is still printed and abx exits 1 without an error envelope; each ' +
      'failed entry carries its own error. Installing again is safe.',
    shape: {
      installed: [
        { agent: 'claude | codex | null', path: 'string', result: 'created | updated | unchanged' },
      ],
      failed: [
        {
          agent: 'claude | codex | null',
          path: 'string',
          error: { code: 'string', message: 'string', hint: 'string | null', retryable: 'boolean' },
        },
      ],
    },
  },

  /**
   * Help notes describing the target directories and upgrade behavior.
   */
  notes: [
    'claude installs to $CLAUDE_CONFIG_DIR/skills/abx/SKILL.md, or ~/.claude/skills/abx/SKILL.md ' +
      'when it is unset. codex installs to $CODEX_HOME/skills/abx/SKILL.md, or ' +
      '~/.codex/skills/abx/SKILL.md.',
    'The abx folder belongs to abx: installing replaces a copy that differs and keeps its ' +
      'permissions. It refuses an abx folder or SKILL.md that is a symbolic link. Run it again ' +
      'with the same options after upgrading abx so the skill matches the installed commands.',
    `${AGENT} and ${DIR} cannot be combined.`,
  ],

  /**
   * Example invocations shown at the bottom of `abx help skill install`.
   */
  examples: [
    'abx skill install',
    `abx skill install ${AGENT} claude ${AGENT} codex`,
    `abx skill install ${DIR} .claude/skills`,
  ],

  /**
   * Writes the skill to every selected directory and reports each file. Throws UsageError for
   * positionals or for --agent combined with --dir.
   */
  run: (args) => {
    const [extra] = args.positionals;
    if (extra !== undefined) {
      throw new UsageError(`Unexpected argument ${JSON.stringify(extra)}. Use ${INSTALL_USAGE}.`);
    }

    const targets = installTargets(args.value(DIR), args.values(AGENT).filter(isSkillAgent));
    const json = args.has(JSON_FLAG.name);
    const installed: Array<InstalledJson> = [];
    const failed: Array<FailedJson> = [];
    for (const { agent, skills } of targets) {
      const path = skillFilePath(skills);
      try {
        const result = installSkill(skills, ABX_SKILL);
        installed.push({ agent, path, result });
        if (!json) {
          console.log(`${describeResult(result)} ${escapeOutput(path)}`);
        }
      } catch (error) {
        if (targets.length === 1) {
          throw error;
        }

        failed.push({ agent, path, error: classify(error) });
        if (!json) {
          console.error(
            diagnostic('Install failed', `${escapeOutput(path)}: ${formatError(error)}`),
          );
        }
      }
    }

    if (json) {
      printJson({ installed, failed });
    }

    if (failed.length > 0 && !json) {
      throw new Error(`Could not install ${failed.length} of ${targets.length} skill files.`);
    }

    return failed.length > 0 ? 1 : 0;
  },
};

/**
 * Prints the abx skill, or installs it with a subcommand.
 */
export const skillCommand: Command = {
  /**
   * Command verb registered on the top-level CLI.
   */
  name: 'skill',

  /**
   * One-line description shown in `abx --help` and `abx help skill`.
   */
  summary: 'Print or install the skill that teaches a coding agent to drive abx.',

  /**
   * Invocation synopses for printing the skill or running `install`.
   */
  usage: ['abx skill', INSTALL_USAGE],

  /**
   * `abx skill` alone takes no options.
   */
  flags: [],

  /**
   * Never requires an interactive TTY.
   */
  terminal: 'never',

  /**
   * Subcommands dispatched under `abx skill`.
   */
  subcommands: [installCommand],

  /**
   * What the skill covers and how a host agent picks it up.
   */
  notes: [
    'The skill is a SKILL.md file for agents on the host, such as Claude Code or Codex. It tells ' +
      'them to check readiness with abx status, launch boxes headlessly, review with abx diff, ' +
      'land with abx land, and clean up.',
    'abx skill prints it on stdout, for agents abx skill install does not know.',
  ],

  /**
   * Example invocations for printing and installing the skill.
   */
  examples: ['abx skill', 'abx skill install', 'abx skill > SKILL.md'],

  /**
   * Prints the skill text on stdout, or rejects an unknown subcommand.
   */
  run: (args) => {
    const [action] = args.positionals;
    if (action !== undefined) {
      throw new UsageError(
        `Unknown skill subcommand ${JSON.stringify(action)}.` +
          didYouMean(action, ['install']) +
          ` Use ${INSTALL_USAGE}.`,
      );
    }

    console.log(ABX_SKILL.trimEnd());
    return 0;
  },
};

/**
 * The skills directories to install into: the explicit --dir, else each named agent's directory
 * once, else Claude Code's. Throws UsageError when --agent and --dir are combined.
 */
const installTargets = (
  directory: string | undefined,
  agents: ReadonlyArray<SkillAgent>,
): Array<{ agent: SkillAgent | null; skills: string }> => {
  if (directory !== undefined) {
    if (agents.length > 0) {
      throw new UsageError(`Pass ${AGENT} or ${DIR}, not both.`);
    }

    return [{ agent: null, skills: resolve(directory) }];
  }

  return unique(agents.length === 0 ? ['claude'] : agents).map((agent) => ({
    agent,
    skills: agentSkillsDirectory(agent, process.env, homedir()),
  }));
};

/**
 * The verb printed before a skill path for each install result.
 */
const describeResult = (result: SkillInstallResult): string =>
  ({ created: 'Installed', updated: 'Updated', unchanged: 'Up to date:' })[result];

/**
 * Whether a parsed --agent value names a known skill agent; parsing already enforces the choices.
 */
const isSkillAgent = (value: string): value is SkillAgent =>
  SKILL_AGENTS.some((agent) => agent === value);

/**
 * Drops repeated agents while keeping the first occurrence's order.
 */
const unique = (agents: ReadonlyArray<SkillAgent>): Array<SkillAgent> => [...new Set(agents)];
