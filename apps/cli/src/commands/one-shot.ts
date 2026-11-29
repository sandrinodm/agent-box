import { getAgent } from '../agents.ts';
import { DIRECTORY_FLAG } from './command.ts';
import { NO_TTY_FLAG } from './launch-options.ts';

/**
 * The argument that ends host arguments; what follows belongs to the guest.
 */
const SEPARATOR = '--';

/**
 * Decides from the raw arguments whether they ask for a one-shot `run` or `shell` launch: one that
 * does not attach a terminal. It never throws, because it also classifies arguments the parser
 * rejected. The rule mirrors `launchBox`: `--no-tty` before `--`, or no terminal, makes any launch
 * one-shot; a guest command after `--` makes a shell one-shot, while an agent with arguments still
 * attaches when it can.
 */
export const isOneShotLaunch = (
  argv: ReadonlyArray<string>,
  hasTerminal: () => boolean,
): boolean => {
  const verb = launchVerb(argv);
  if (verb === undefined) {
    return false;
  }

  const separator = argv.indexOf(SEPARATOR);
  const host = separator < 0 ? argv : argv.slice(0, separator);
  if (host.includes(NO_TTY_FLAG)) {
    return true;
  }

  if (verb === 'shell' && separator >= 0 && separator < argv.length - 1) {
    return true;
  }

  return !hasTerminal();
};

/**
 * Returns `shell` or `run` when the first word after the leading options names a launch, counting
 * agent shortcuts as `run`. Unknown leading options are skipped like flags without a value.
 */
const launchVerb = (argv: ReadonlyArray<string>): 'run' | 'shell' | undefined => {
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? '';
    if (argument === SEPARATOR) {
      return undefined;
    }

    if (argument === DIRECTORY_FLAG) {
      index++;
    } else if (!argument.startsWith('-')) {
      if (argument === 'shell') {
        return 'shell';
      }

      return argument === 'run' || getAgent(argument) !== undefined ? 'run' : undefined;
    }
  }

  return undefined;
};
