import { isatty } from 'node:tty';

import type { Argument, Command, HelpPage } from './command.ts';
import type { Flag } from './flags.ts';

import { AGENT_NAMES } from '../agents.ts';
import { theme } from '../output/style.ts';
import { detail, foot, section, terminalPage } from '../output/terminal.ts';
import { GLOBAL_FLAGS } from './command.ts';
import { flagDescription, flagSyntax } from './flags.ts';
import { DESCRIPTION, JSON_USAGE, TOP_LEVEL_FLAGS } from './help-reference.ts';

/**
 * Column width used to align command names and aliases in the overview listing.
 */
const COMMAND_NAME_WIDTH = 16;

/**
 * Section heading introducing the built-in agent list in overview and `run` help.
 */
const AGENT_HEADING = 'Built-in agents';

/**
 * Section heading for options accepted before or after any command name.
 */
const GLOBAL_HEADING = 'Global options';

/**
 * Top-level invocation synopses printed under Usage in the CLI overview.
 */
const OVERVIEW_USAGE = ['abx [-C DIR] [--no-git] <command> [options]', 'abx --version'];

/**
 * The heading of the root list of first commands.
 */
const START_HERE_HEADING = 'Start here';

/**
 * The commands shown under Start here, each with its reason.
 */
const START_HERE: ReadonlyArray<readonly [string, string]> = [
  ['abx status', 'Check that abx is ready and see what to run next.'],
  ['abx image build', 'Build the image new boxes start from.'],
  ['abx auth set claude', 'Save how claude signs in. Other agents work the same way.'],
  ['abx claude fix-auth', 'Start the agent in a box named fix-auth.'],
  ['abx diff fix-auth', 'Review the box commits before landing them (Git).'],
  ['abx land fix-auth', 'Apply the reviewed commits to your checkout (Git).'],
];

/**
 * The heading of a command's positional arguments.
 */
const ARGUMENTS_HEADING = 'Arguments';

/**
 * The heading of a command's subcommand rows.
 */
const SUBCOMMANDS_HEADING = 'Subcommands';

/**
 * The heading of the options that only apply when a box is created.
 */
const CREATION_HEADING = 'When creating a box';

/**
 * What an existing box requires of a creation option.
 */
const CREATION_NOTE = "Must match the box's recorded value when it already exists.";

/**
 * Footer hint pointing users from the overview to per-command help and the JSON reference.
 */
const OVERVIEW_HINT = `Use abx help <command> for options, or ${JSON_USAGE} for JSON.`;

/**
 * Group heading for commands that start or attach to a box in the terminal overview.
 */
const LAUNCH_HEADING = 'Start a box';

/**
 * Footnote under the launch group explaining how `/work` is initialized in Git vs. scratch scopes.
 */
const LAUNCH_HINT =
  'Outside Git, new boxes start with an empty /work. Inside Git, new boxes start from HEAD.';

/**
 * The exit statuses every command shares.
 */
const COMMAND_EXIT_SUMMARY = 'Exit status: 0 success, 1 failure, 2 usage error.';

/**
 * Overview exit-status summary adding the 125 one-shot launch failure code.
 */
const EXIT_SUMMARY = COMMAND_EXIT_SUMMARY + ' One-shot run and shell exit 125 when abx fails.';

/**
 * Prints the overview shown by abx, abx help and abx --help.
 */
export function printOverview(commands: ReadonlyArray<Command>): void {
  console.log(renderOverview(commands, isatty(1)));
}

/**
 * Renders the overview for a terminal or for a pipe.
 */
export function renderOverview(commands: ReadonlyArray<Command>, terminal: boolean): string {
  return (terminal ? terminalOverview(commands) : plainOverview(commands)).join('\n');
}

/**
 * Builds the overview as plain lines for a pipe.
 */
function plainOverview(commands: ReadonlyArray<Command>): Array<string> {
  const lines = [
    'abx  ' + DESCRIPTION,
    '',
    'Usage',
    ...OVERVIEW_USAGE.map((usage) => '  ' + usage),
    '',
    START_HERE_HEADING,
    ...startHereRows(),
    '',
    'Commands',
  ];
  for (const command of commands) {
    lines.push(overviewCommandRow(command));
  }

  lines.push(
    '',
    GLOBAL_HEADING,
    ...flagRows([...GLOBAL_FLAGS, ...TOP_LEVEL_FLAGS], false),
    '',
    AGENT_HEADING,
    '  ' + AGENT_NAMES.join(', '),
    '',
    'Notes',
    '  ' + EXIT_SUMMARY,
    '  ' + OVERVIEW_HINT,
  );
  return lines;
}

/**
 * Prints a rendered topic help page to stdout, adapting styling to whether stdout is a TTY.
 */
export function printHelp(page: TopicPage, topic: string): void {
  console.log(renderHelp(page, topic, isatty(1)));
}

/**
 * A help page, with the subcommands a command lists in its own help.
 */
export type TopicPage = HelpPage & { subcommands?: ReadonlyArray<Command> };

/**
 * Renders the help of one topic for a terminal or for a pipe.
 */
export function renderHelp(page: TopicPage, topic: string, terminal: boolean): string {
  const heading = terminal ? section : (label: string) => label;
  const quiet = terminal ? detail : (text: string) => text;
  const lines = terminal
    ? [terminalPage('Help · ' + topic), detail(page.summary)]
    : ['abx ' + topic + '  ' + page.summary];
  const usageIndent = terminal ? '  ' + detail(theme.rail) : '  ';
  lines.push('', heading('Usage'), ...page.usage.map((usage) => usageIndent + usage));
  if (page.arguments !== undefined && page.arguments.length > 0) {
    const rows = page.arguments.map((argument): [string, string] => [
      argumentSyntax(argument),
      argument.description,
    ]);
    lines.push('', heading(ARGUMENTS_HEADING), ...describedRows(rows, terminal));
  }

  if (page.subcommands !== undefined && page.subcommands.length > 0) {
    const width = Math.max(...page.subcommands.map((sub) => sub.name.length)) + 2;
    lines.push(
      '',
      heading(SUBCOMMANDS_HEADING),
      ...page.subcommands.map((sub) => '  ' + sub.name.padEnd(width) + sub.summary),
    );
  }

  const shown = page.flags.filter((entry) => entry.hidden !== true);
  const options = shown.filter((entry) => entry.appliesAt === undefined);
  const creation = shown.filter((entry) => entry.appliesAt === 'creation');
  if (options.length > 0) {
    lines.push('', heading('Options'), ...flagRows(options, terminal));
  }

  if (creation.length > 0) {
    lines.push(
      '',
      heading(CREATION_HEADING),
      '  ' + quiet(CREATION_NOTE),
      ...flagRows(creation, terminal),
    );
  }

  lines.push('', '  ' + quiet(compactGlobals()));
  if (topic === 'run') {
    lines.push('', heading(AGENT_HEADING), '  ' + AGENT_NAMES.join(', '));
  }

  const notes = [...page.notes, COMMAND_EXIT_SUMMARY];
  lines.push('', heading('Notes'), ...notes.map((note) => (note ? '  ' + note : '')));
  const formatExample = terminal ? exampleRow : (example: string) => '  ' + example;
  lines.push('', heading('Examples'), ...page.examples.map(formatExample));
  return lines.join('\n');
}

/**
 * One line that names the global options, so a command page does not repeat their table.
 */
function compactGlobals(): string {
  const names = [...GLOBAL_FLAGS.map(flagSyntax), '-h'];
  return `${GLOBAL_HEADING}: ${names.join(', ')} (see abx --help)`;
}

/**
 * Formats an argument as `<name>`, `[name]`, or with `...` when it repeats.
 */
function argumentSyntax(argument: Argument): string {
  const repeat = argument.repeatable === true ? '...' : '';
  return argument.optional === true ? `[${argument.name}${repeat}]` : `<${argument.name}>${repeat}`;
}

/**
 * Formats visible flags into two-line syntax and description rows, omitting hidden options.
 */
function flagRows(flags: ReadonlyArray<Flag>, terminal: boolean): Array<string> {
  const rows = flags.flatMap((entry): Array<[string, string]> =>
    entry.hidden === true ? [] : [[flagSyntax(entry), flagDescription(entry)]],
  );
  return describedRows(rows, terminal);
}

/**
 * Rows of a name line followed by its indented description.
 */
function describedRows(
  rows: ReadonlyArray<readonly [string, string]>,
  terminal: boolean,
): Array<string> {
  const indent = terminal ? '    ' : '      ';
  return rows.flatMap(([name, description]) => [
    '  ' + name,
    indent + (terminal ? detail(description) : description),
  ]);
}

/**
 * The commands to run first, with a short reason each.
 */
function startHereRows(): Array<string> {
  const width = Math.max(...START_HERE.map(([command]) => command.length)) + 2;
  return START_HERE.map(([command, reason]) => '  ' + command.padEnd(width) + reason);
}

/**
 * Builds the overview as styled lines for a terminal.
 */
function terminalOverview(commands: ReadonlyArray<Command>): Array<string> {
  const groups = new Map<string, Array<Command>>();
  for (const command of commands) {
    const label = overviewGroup(command.name);
    const group = groups.get(label);
    if (group) {
      group.push(command);
    } else {
      groups.set(label, [command]);
    }
  }

  const lines = [
    terminalPage('Help'),
    detail(DESCRIPTION),
    '',
    section('Usage'),
    ...OVERVIEW_USAGE.map((usage) => '  ' + detail(theme.rail) + usage),
    '',
    section(START_HERE_HEADING),
    ...startHereRows(),
  ];
  for (const [label, group] of groups) {
    lines.push('', section(label), ...group.map(overviewCommandRow));
    if (label === LAUNCH_HEADING) {
      lines.push(
        '  ' + foot(LAUNCH_HINT),
        '     ' + detail('Use abx shell --no-git to start with an empty /work inside a checkout.'),
      );
    }
  }

  lines.push(
    '',
    section(GLOBAL_HEADING),
    ...flagRows([...GLOBAL_FLAGS, ...TOP_LEVEL_FLAGS], true),
    '',
    section(AGENT_HEADING),
    '  ' + AGENT_NAMES.join(', '),
    '',
    '  ' + detail(EXIT_SUMMARY),
    foot(OVERVIEW_HINT),
  );
  return lines;
}

/**
 * Maps a top-level command name to its section heading in the grouped terminal overview.
 */
function overviewGroup(command: string): string {
  switch (command) {
    case 'run':
    case 'shell':
    case 'tui':
    case 'wizard':
      return LAUNCH_HEADING;
    case 'ls':
    case 'net':
    case 'stop':
    case 'rm':
    case 'workspace':
      return 'Manage boxes';
    case 'diff':
    case 'land':
      return 'Review and land changes';
    default:
      return 'Setup and reference';
  }
}

/**
 * Formats one command row in the overview, displaying `<agent>, run` for `run` and aliases
 * otherwise.
 */
function overviewCommandRow(command: Command): string {
  const names =
    command.name === 'run' ? ['<agent>', 'run'] : [command.name, ...(command.aliases ?? [])];
  return '  ' + names.join(', ').padEnd(COMMAND_NAME_WIDTH) + command.summary;
}

/**
 * Prefixes an example command line with a muted `$ ` prompt for terminal help output.
 */
function exampleRow(example: string): string {
  return '  ' + detail('$ ') + example;
}
