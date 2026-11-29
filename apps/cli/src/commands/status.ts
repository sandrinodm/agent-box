import { hostSupportLabel } from '@agent-box/host-platform';
import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import type { NextStep, Readiness } from '../status/readiness.ts';
import type { Command, CommandContext } from './command.ts';

import { checkHome } from '../home.ts';
import { foot, terminalPage } from '../output/terminal.ts';
import { currentPlatform, inspectRequirements } from '../platform/requirements.ts';
import { readReadiness } from '../status/readiness.ts';
import { unexpectedArgument } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { readCurrent } from './workspace.ts';

/**
 * The page title of the human report.
 */
const TITLE = 'Status';

/**
 * Reports whether smolvm, the image, agent sign-ins and the current workspace are ready, and what
 * to run next. Reads files and probes the smolvm version; starts nothing and writes nothing.
 */
export const statusCommand: Command = {
  /**
   * Command verb invoked as `abx status`.
   */
  name: 'status',

  /**
   * One-line description rendered in command listings and `abx help status`.
   */
  summary: 'Check host support, dependencies and readiness to start boxes.',

  /**
   * Invocation synopsis accepting only the optional `--json` flag.
   */
  usage: ['abx status [--json]'],

  /**
   * Supported flags for `abx status` (`--json` only).
   */
  flags: [JSON_FLAG],

  /**
   * Readiness reporting never requires an interactive terminal.
   */
  terminal: 'never',

  /**
   * The readiness document that status --json prints.
   */
  json: {
    description:
      '"home.layout" is null for a missing or empty home. "backend" is the smolvm check; ' +
      '"error" is present only when it is not supported. "image" is null when its metadata is ' +
      'damaged; "agents" lists the agents it contains. Each agent entry has "auth" from ' +
      'abx auth status --json, and "ready" means it is in the image and has a saved sign-in. ' +
      '"workspace" is abx workspace --json, or null when this folder cannot hold boxes. "next" ' +
      'lists setup steps (empty argv for manual installation); "needsTerminal" marks those that prompt or ' +
      'attach a terminal.',
    shape: {
      host: {
        os: 'darwin | linux | other',
        arch: 'arm64 | x64 | other',
        guestArch: 'arm64 | amd64 | other',
        support: 'supported | refuse',
        warning: 'string | null',
      },
      requirements: [
        {
          name: 'string',
          ok: 'boolean',
          required: 'boolean',
          unsafe: 'true (optional)',
          detail: 'string',
          hint: 'string | null',
        },
      ],
      home: { path: 'string', layout: 'number | null', exists: 'boolean' },
      backend: {
        binary: 'string | null',
        version: 'string | null',
        supported: 'boolean',
        error: 'string (optional)',
      },
      image: {
        present: 'boolean',
        template: 'string | null',
        agents: ['string'],
        digest: 'string | null',
        guestArch: 'arm64 | amd64 | null',
        metadataVersion: '1 | 2 | null',
        artifactDigest: 'string | null',
      },
      agents: [{ name: 'string', inImage: 'boolean', ready: 'boolean', auth: 'object | null' }],
      workspace: 'object | null',
      next: [{ argv: ['string'], needsTerminal: 'boolean', reason: 'string' }],
    },
  },

  /**
   * Help notes covering Linux filesystem requirements and read-only guarantees.
   */
  notes: [
    'On Linux, place ABX_HOME and ABX_SMOLVM_STATE_DIR on local ext4. btrfs and XFS are unqualified.',
    'For a missing Linux state root, status checks the nearest existing parent.',
    'status never starts a VM, never creates $ABX_HOME and never writes a workspace marker.',
    'Missing host requirements include install hints. Optional tools are advisory. abx image shows only the ' +
      'image part.',
  ],

  /**
   * Example invocations for human and JSON status reports.
   */
  examples: ['abx status', 'abx status --json'],

  /**
   * Rejects positional arguments, probes host and workspace readiness, and prints the report.
   */
  run: (args, context) => {
    const [extra] = args.positionals;
    if (extra !== undefined) {
      throw unexpectedArgument('status', extra);
    }

    const readiness = readStatus(context);
    if (args.has(JSON_FLAG.name)) {
      printJson(readiness);
    } else {
      printStatus(readiness);
    }

    return 0;
  },
};

/**
 * Reads readiness for the current folder with the real smolvm probe.
 */
export const readStatus = (
  context: Pick<CommandContext, 'scratch' | 'lock' | 'platform'>,
): Readiness =>
  readReadiness({
    home: checkHome(),
    platform: inspectRequirements(context.platform ?? currentPlatform()),
    workspace: () => {
      try {
        return readCurrent(context, { readOnly: true });
      } catch {
        return null;
      }
    },
  });

/**
 * Prints readiness as labelled lines, framed as a page on a terminal.
 */
const printStatus = (readiness: Readiness): void => {
  const lines = statusLines(readiness);
  const terminal = isatty(1);
  const width = Math.max(...lines.map(([label]) => label.length));
  const body = lines.map(([label, value]) =>
    terminal ? `  ${label.padEnd(width)}  ${value}` : `${label}\t${value}`,
  );
  const [next] = readiness.next;
  const footer = terminal && next !== undefined ? ['', foot(`Next: ${stepLabel(next)}`)] : [];
  const page = terminal ? [terminalPage(TITLE), ''] : [];
  console.log([...page, ...body, ...footer].join('\n'));
};

/**
 * The labelled lines of the human report.
 */
const statusLines = (readiness: Readiness): Array<[string, string]> => {
  const { host, home, image, agents, workspace, next } = readiness;
  const support = hostSupportLabel(host.support);
  const { warning } = host;
  const lines: Array<[string, string]> = [
    ['host', `${host.os} ${host.arch} (${support})${warning === null ? '' : ': ' + warning}`],
    ['home', `${escapeOutput(home.path)}${home.exists ? '' : ' (not created yet)'}`],
    ['image', imageLine(image)],
  ];
  for (const item of readiness.requirements) {
    const unavailable = item.unsafe ? 'unsafe' : 'missing';
    const label = item.required ? unavailable : 'optional, ' + unavailable;
    const state = item.ok ? 'ok' : label;
    const hint = item.hint === null ? '' : ` — ${escapeOutput(item.hint)}`;
    lines.push(['requirement', `${item.name}: ${state}: ${escapeOutput(item.detail)}${hint}`]);
  }

  for (const agent of agents) {
    if (agent.inImage) {
      lines.push(['agent', `${agent.name}: ${agent.ready ? 'ready' : 'no saved sign-in'}`]);
    }
  }

  lines.push([
    'workspace',
    workspace === null
      ? 'none: this folder cannot hold boxes'
      : `${workspace.kind} ${escapeOutput(workspace.folder)}, ${workspace.boxes.live} live boxes`,
  ]);
  for (const step of next) {
    lines.push(['next', stepLabel(step)]);
  }

  return lines;
};

/**
 * Formats a setup next step as `<command> (<reason>)`, or just `<reason>` when `argv` is empty for
 * manual installation steps.
 */
function stepLabel(step: NextStep): string {
  return step.argv.length ? `${step.argv.join(' ')}  (${step.reason})` : step.reason;
}

/**
 * Describes the installed image in one line.
 */
const imageLine = (image: Readiness['image']): string => {
  if (image === null) {
    return 'damaged; rebuild it';
  }

  if (!image.present || image.template === null) {
    return 'none';
  }

  const agents = image.agents.length > 0 ? image.agents.join(', ') : 'no agents';
  return `${image.template} (${agents})`;
};
