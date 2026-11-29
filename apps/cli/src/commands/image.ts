import type { AgentAdapter } from '@agent-box/agent-api';
import type { ImageBuildEvent, ImageBuildStep } from '@agent-box/images';

import { buildImage } from '@agent-box/images';
import { escapeOutput } from '@agent-box/smolvm';
import { isatty } from 'node:tty';

import type { ImageReadiness } from '../status/readiness.ts';
import type { Command } from './command.ts';

import { AGENT_NAMES, getAgent, requireAgent } from '../agents.ts';
import { withImageBuildLock } from '../auth/verification/template-lock.ts';
import { checkHome } from '../home.ts';
import { CliError } from '../output/cli-error.ts';
import { beginActivity, endActivity, failStep, settle, step } from '../output/progress.ts';
import { foot, notice, printResult, terminalPage } from '../output/terminal.ts';
import { readImageReadiness } from '../status/readiness.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Flag forcing a fresh template build instead of reusing a matching installed image.
 */
const REBUILD = '--rebuild';

/**
 * Shared usage synopsis for `abx image build`, referenced by help text and unknown-subcommand
 * errors.
 */
const USAGE = `abx image build [${REBUILD}] [agent...]`;

/**
 * Subcommand that builds or reuses the Linux guest base image for new boxes.
 */
const buildCommand: Command = {
  /**
   * Subcommand verb under `abx image`.
   */
  name: 'build',

  /**
   * One-line description shown under `abx help image` and `abx help image build`.
   */
  summary: 'Build or rebuild the matching Linux guest image used by new boxes.',

  /**
   * Invocation synopsis rendered under Usage.
   */
  usage: [`${USAGE} [--json]`],

  /**
   * Optional repeatable list of built-in agent names to install into the template.
   */
  arguments: [
    {
      name: 'agent',
      description: 'Agents to install. Defaults to every built-in agent.',
      optional: true,
      repeatable: true,
    },
  ],

  /**
   * Rebuild-override and JSON output flags accepted by `abx image build`.
   */
  flags: [flag(REBUILD, 'Build a fresh image even if a matching template exists.'), JSON_FLAG],

  /**
   * Never requires an interactive TTY; streams progress lines to stderr when piped.
   */
  terminal: 'never',

  /**
   * The result of image build --json.
   */
  json: {
    description:
      'The image new boxes now use. "reused" is true when an intact image with the same agents ' +
      'already existed and nothing was built.',
    shape: {
      template: 'string',
      digest: 'string',
      agents: ['string'],
      guestArch: 'arm64 | amd64',
      metadataVersion: '1 | 2',
      artifactDigest: 'string | null',
      reused: 'boolean',
    },
  },

  /**
   * Default agent selection, build duration, and stderr progress notes for help output.
   */
  notes: [
    'Omit the agent names to include all available built-ins. Existing boxes keep their image.',
    `Available agents: ${AGENT_NAMES.join(', ')}.`,
    'A build takes several minutes. Without a terminal, each step is printed as an "abx: " line ' +
      'on stderr. Each agent installation has a 10-minute host deadline.',
  ],

  /**
   * Example invocations demonstrating full, selective, and forced rebuilds.
   */
  examples: [
    'abx image build',
    'abx image build codex',
    'abx image build claude codex',
    `abx image build ${REBUILD} codex`,
  ],

  /**
   * Validates agent names, acquires the image build lock, builds or reuses the template, and prints
   * the result.
   */
  run: (args, context) => {
    const agents = imageAgents(args.positionals);
    const json = args.has(JSON_FLAG.name);
    let reused = false;
    beginActivity('Image build', agents.map((agent) => agent.id).join(', '));
    step('Open smolvm', { transient: true });
    const host = context.openHost();
    const image = buildVerifiedImage(host.backend, {
      home: host.home,
      target: host.target,
      refresh: args.has(REBUILD),
      agents,
      withBuildLock: (action) => {
        step('Wait for another image build to finish', { transient: true });
        return withImageBuildLock(host.lock, host.home, () => {
          settle();
          const result = action();
          if (json) {
            printBuildJson(host.home, reused);
          }

          return result;
        });
      },
      onProgress: (event) => {
        reused ||= event.kind === 'reuse';
        reportBuildEvent(event);
      },
    });
    if (!json) {
      printResult('Image ready', escapeOutput(image));
    }

    return 0;
  },
};

/**
 * Preserves the build verifier’s failure code in the CLI error envelope.
 */
const buildVerifiedImage: typeof buildImage = (backend, build) => {
  try {
    return buildImage(backend, build);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'policy-mismatch') {
      throw new CliError(error.code, error.message);
    }

    throw error;
  }
};

/**
 * Reports the descriptor while the build lock still protects the published selection.
 */
function printBuildJson(home: string, reused: boolean): void {
  endActivity(undefined, { ifShown: true });
  const built = readImageReadiness(home);
  printJson({
    template: built.template,
    digest: built.digest,
    agents: built.agents,
    guestArch: built.guestArch,
    metadataVersion: built.metadataVersion,
    artifactDigest: built.artifactDigest,
    reused,
  });
}

/**
 * Shows the installed image, or builds one with all available built-ins or an explicit agent
 * selection.
 */
export const imageCommand: Command = {
  /**
   * Command verb registered on the top-level CLI.
   */
  name: 'image',

  /**
   * One-line description shown in `abx --help` and `abx help image`.
   */
  summary: 'Show or build the base image for new boxes.',

  /**
   * Invocation synopses for inspecting the current image or running `build`.
   */
  usage: ['abx image [--json]', USAGE],

  /**
   * Flags accepted by `abx image` without a subcommand.
   */
  flags: [JSON_FLAG],

  /**
   * Never requires an interactive TTY.
   */
  terminal: 'never',

  /**
   * Subcommands dispatched under `abx image`.
   */
  subcommands: [buildCommand],

  /**
   * The installed image that image --json prints.
   */
  json: {
    description:
      'The installed image, as "image" in abx status --json. Without one, "present" is false. ' +
      'Read from the image metadata; the pack itself is verified when a box is created.',
    shape: {
      present: 'boolean',
      template: 'string | null',
      agents: ['string'],
      digest: 'string | null',
      guestArch: 'arm64 | amd64 | null',
      metadataVersion: '1 | 2 | null',
      artifactDigest: 'string | null',
    },
  },

  /**
   * Relationship between `abx image` and `abx status` shown in help output.
   */
  notes: [
    'abx image alone shows the installed image and the agents it contains, the same data as ' +
      '"image" in abx status --json. Without an image it says how to build one.',
    'abx status adds smolvm, sign-ins and the workspace, and lists what to run next.',
  ],

  /**
   * Example invocations for inspecting and building base images.
   */
  examples: ['abx image', 'abx image build codex', 'abx image build claude codex'],

  /**
   * Prints installed image metadata as text or JSON without creating host state, or rejects unknown
   * subcommands.
   */
  run: (args) => {
    const [action] = args.positionals;
    if (action !== undefined) {
      throw new UsageError(
        `Unknown image subcommand ${JSON.stringify(action)}.` +
          didYouMean(action, ['build']) +
          ` Use ${USAGE}.`,
      );
    }

    const image = readImageReadiness(checkHome());
    if (args.has(JSON_FLAG.name)) {
      printJson(image);
    } else {
      printImage(image);
    }

    return 0;
  },
};

/**
 * Prints the installed image, or how to build one.
 */
function printImage(image: ImageReadiness): void {
  const terminal = isatty(1);
  const lines = imageLines(image, terminal);
  console.log((terminal ? [terminalPage('Image'), '', ...lines] : lines).join('\n'));
}

/**
 * The fields of the installed image as aligned lines on a terminal, or `field<TAB>value` lines.
 */
function imageLines(image: ImageReadiness, terminal: boolean): Array<string> {
  if (image.template === null) {
    const message = `No base image is installed. Build one with ${USAGE}.`;
    return [terminal ? foot(message) : message];
  }

  const agents = image.agents.length > 0 ? image.agents.join(', ') : 'none';
  const fields: Array<[string, string]> = [
    ['Template', image.template],
    ['Agents', agents],
    ['Digest', image.digest ?? '-'],
  ];
  return fields.map(([label, value]) =>
    terminal ? `  ${label.padEnd(8)}  ${value}` : `${label.toLowerCase()}\t${value}`,
  );
}

/**
 * Forwards an image-build progress event to the terminal progress reporter or stderr notice stream.
 */
function reportBuildEvent(event: ImageBuildEvent): void {
  if (event.kind === 'cleanup-failed') {
    notice('Could not clean up an agent-box image build machine. Inspect smolvm status.');
    return;
  }

  if (event.kind === 'cleanup' && event.afterFailure) {
    failStep();
    step(buildStepLabel(event), { transient: true });
    return;
  }

  step(buildStepLabel(event));
}

/**
 * Formats a build step into the short status label shown by the progress reporter.
 */
function buildStepLabel(event: ImageBuildStep): string {
  switch (event.kind) {
    case 'reuse':
      return 'Reuse the matching image';
    case 'boot-builder':
      return 'Boot build machine';
    case 'prepare-base':
      return 'Install base packages';
    case 'install-agent':
      return `Install ${event.agent} ${event.version}`;
    case 'seal':
      return 'Seal build machine';
    case 'pack':
      return 'Pack image';
    case 'verify-clone':
      return event.isolation ? 'Verify clone isolation' : 'Verify restored image';
    case 'publish':
      return 'Publish image';
    case 'cleanup':
      return 'Remove build machines';
    default: {
      const unexpected: never = event;
      return unexpected;
    }
  }
}

/**
 * Resolves positional agent names to adapters, defaulting to every built-in agent when empty and
 * throwing a `UsageError` with a suggestion for unknown names.
 */
function imageAgents(names: ReadonlyArray<string>): Array<AgentAdapter> {
  if (names.length === 0) {
    return AGENT_NAMES.map(requireAgent);
  }

  return names.map((name) => {
    const agent = getAgent(name);
    if (agent === undefined) {
      throw new UsageError(
        `Unknown agent ${JSON.stringify(name)}.` +
          didYouMean(name, AGENT_NAMES) +
          ` Choose from ${AGENT_NAMES.join(', ')}.`,
      );
    }

    return agent;
  });
}
