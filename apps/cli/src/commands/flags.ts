import { didYouMean } from './suggest.ts';
import { UsageError } from './usage-error.ts';

/**
 * Token that ends host option parsing and forwards all following arguments verbatim to the guest.
 */
const SEPARATOR = '--';

/**
 * Prefix that identifies a long option name such as `--mode`.
 */
const LONG_PREFIX = '--';

/**
 * Prefix that identifies a short option token such as `-s`.
 */
const SHORT_PREFIX = '-';

/**
 * Option token split into its flag name and optional inline `=value` payload.
 */
type SplitOption = {
  /**
   * Option name including its leading dashes, before any `=`.
   */
  name: string;

  /**
   * Substring after the first `=`, or undefined when no inline value was attached.
   */
  inline: string | undefined;
};

/**
 * One host option of a command. The same table drives parsing, human help and the JSON reference.
 *
 * - `value` names the option's value (`MODE`); an option with neither `value` nor `choices` is a
 *   boolean switch.
 * - `choices` lists the only accepted values.
 * - `default` describes what applies when the option is absent, for help only.
 * - `repeatable` options collect every occurrence; repeating any other option is a usage error.
 * - `appliesAt` groups options that only take effect at one moment of a box's life.
 * - `hidden` options are accepted but left out of text help; `deprecated` marks them in the
 *   reference.
 */
export type Flag = {
  /**
   * Canonical long option name including its leading `--`, used as the lookup key in `ParsedArgs`.
   */
  readonly name: string;

  /**
   * Optional single-letter alias including its leading `-`, accepted interchangeably with `name`.
   */
  readonly short?: string;

  /**
   * Placeholder label for the option's argument in help text; marks the option as value-taking.
   */
  readonly value?: string;

  /**
   * Exhaustive list of accepted argument values; marks the option as value-taking and validates
   * input.
   */
  readonly choices?: ReadonlyArray<string>;

  /**
   * Display-only default value appended to help text when the option is omitted.
   */
  readonly default?: string;

  /**
   * Whether the option may be specified multiple times and collected via `ParsedArgs.values`.
   */
  readonly repeatable?: boolean;

  /**
   * Groups the option with others that apply at the same moment, such as box creation.
   */
  readonly appliesAt?: FlagMoment;

  /**
   * Leaves the option out of text help while it stays accepted.
   */
  readonly hidden?: boolean;

  /**
   * Marks the option as deprecated in the JSON reference.
   */
  readonly deprecated?: boolean;

  /**
   * Human-readable explanation of the option shown in help output and the JSON reference.
   */
  readonly description: string;
};

/**
 * The moment an option applies at: when the box is created.
 */
export type FlagMoment = 'creation';

/**
 * What a command accepts: its options, and whether arguments after `--` go to the guest.
 */
export type ArgumentSpec = {
  /**
   * The command as the user typed it, such as `shell` or `auth set`, for messages and help hints.
   */
  readonly command: string;

  /**
   * Complete table of options accepted by this command during parsing.
   */
  readonly flags: ReadonlyArray<Flag>;

  /**
   * Whether `--` is allowed to capture trailing pass-through arguments for the guest.
   */
  readonly rest?: boolean;
};

/**
 * Parsed command-line arguments. `rest` holds the arguments after `--`, verbatim, or is undefined
 * when there was no separator.
 */
export type ParsedArgs = {
  /**
   * Non-option arguments before `--`, in the order they appeared on the command line.
   */
  readonly positionals: ReadonlyArray<string>;

  /**
   * Arguments appearing after `--` verbatim, or undefined when `--` was not present.
   */
  readonly rest: ReadonlyArray<string> | undefined;

  /**
   * Whether the option appeared at all.
   */
  readonly has: (name: string) => boolean;

  /**
   * The value of a single-valued option, or undefined when absent.
   */
  readonly value: (name: string) => string | undefined;

  /**
   * Every value of a repeatable option, in order.
   */
  readonly values: (name: string) => ReadonlyArray<string>;
};

/**
 * Builds a documented option. Pass `value` for an option that takes an argument.
 */
export const flag = (
  name: string,
  description: string,
  details: Omit<Flag, 'name' | 'description'> = {},
): Flag => ({
  name,
  description,
  ...details,
});

/**
 * Parses argv against a command's option table.
 *
 * Accepts `--flag value` and `--flag=value` (and `-s value`, `-s=value` for short names). A value
 * that starts with `-` must use the `=` form. Throws a UsageError naming the command for an unknown
 * option (with a suggestion when one is close), a missing or disallowed value, a repeated
 * single-valued option, or `--` on a command that passes nothing to the guest.
 */
export const parseArgs = (args: ReadonlyArray<string>, spec: ArgumentSpec): ParsedArgs => {
  const values = new Map<string, Array<string>>();
  const positionals: Array<string> = [];
  let rest: Array<string> | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? '';
    if (argument === SEPARATOR) {
      if (!spec.rest) {
        throw new UsageError(`abx ${spec.command} does not accept arguments after --.`);
      }

      rest = args.slice(index + 1);
      break;
    }

    if (!isOption(argument)) {
      positionals.push(argument);
      continue;
    }

    const { name, inline } = splitOption(argument);
    const option = findFlag(spec, name);
    const value = readValue(spec, option, inline, () => args[index + 1]);
    if (takesValue(option) && inline === undefined) {
      index++;
    }

    const previous = values.get(option.name);
    if (previous !== undefined && !option.repeatable) {
      throw new UsageError(`${option.name} can be given only once.`);
    }

    values.set(option.name, [...(previous ?? []), value]);
  }

  return {
    positionals,
    rest,
    has: (name) => values.has(name),
    value: (name) => values.get(name)?.[0],
    values: (name) => values.get(name) ?? [],
  };
};

/**
 * Formats an option for help, such as `-s, --session NAME` or `--net off|restricted`.
 */
export const flagSyntax = (option: Flag): string => {
  const names = option.short === undefined ? option.name : `${option.short}, ${option.name}`;
  const value = option.choices?.join('|') ?? option.value;
  return value === undefined ? names : `${names} ${value}`;
};

/**
 * Describes an option for help, adding its default.
 */
export const flagDescription = (option: Flag): string => {
  const repeat = option.repeatable ? ' Repeatable.' : '';
  const fallback = option.default === undefined ? '' : ` Default: ${option.default}.`;
  return option.description + repeat + fallback;
};

/**
 * Whether an option takes a value: it names one or lists the accepted choices.
 */
export const takesValue = (option: Flag): boolean =>
  option.value !== undefined || option.choices !== undefined;

/**
 * Throws a usage error for an unexpected positional argument, naming the help topic.
 */
export const unexpectedArgument = (command: string, argument: string): UsageError =>
  new UsageError(`Unexpected argument ${JSON.stringify(argument)}. See abx help ${command}.`);

/**
 * Reports whether an argv token looks like an option flag; a bare `-` is treated as positional.
 */
function isOption(argument: string): boolean {
  return argument.startsWith(SHORT_PREFIX) && argument !== SHORT_PREFIX;
}

/**
 * Separates an option token at its first `=` into flag name and inline value.
 */
function splitOption(argument: string): SplitOption {
  const equals = argument.indexOf('=');
  if (equals < 0) {
    return { name: argument, inline: undefined };
  }

  return { name: argument.slice(0, equals), inline: argument.slice(equals + 1) };
}

/**
 * Looks up a flag definition by long or short name, throwing a `UsageError` with a suggestion if
 * unknown.
 */
function findFlag(spec: ArgumentSpec, name: string): Flag {
  const match = spec.flags.find((option) => option.name === name || option.short === name);
  if (match !== undefined) {
    return match;
  }

  const names = spec.flags.flatMap((option) =>
    option.short === undefined ? [option.name] : [option.name, option.short],
  );
  const known = name.startsWith(LONG_PREFIX)
    ? names.filter((entry) => entry.startsWith(LONG_PREFIX))
    : names;
  throw new UsageError(
    `Unknown option ${JSON.stringify(name)} for abx ${spec.command}.` +
      didYouMean(name, known) +
      ` See abx help ${spec.command}.`,
  );
}

/**
 * Resolves and validates the value for a parsed option, returning `""` for boolean switches and
 * throwing a `UsageError` for missing, unexpected, or disallowed values.
 */
function readValue(
  spec: ArgumentSpec,
  option: Flag,
  inline: string | undefined,
  next: () => string | undefined,
): string {
  if (!takesValue(option)) {
    if (inline !== undefined) {
      throw new UsageError(`${option.name} does not take a value. See abx help ${spec.command}.`);
    }

    return '';
  }

  const value = inline ?? next();
  const missing = value === undefined || value === '';
  // Only the = form can carry a value that looks like an option.
  const optionLike = !missing && inline === undefined && isOption(value);
  if (missing || optionLike) {
    const hint = optionLike ? ` Use ${option.name}=VALUE for a value that starts with -.` : '';
    throw new UsageError(`${option.name} requires a value.${hint}`);
  }

  if (option.choices !== undefined && !option.choices.includes(value)) {
    throw new UsageError(
      `${option.name} must be one of ${option.choices.join(', ')}, not ${JSON.stringify(value)}.`,
    );
  }

  return value;
}
