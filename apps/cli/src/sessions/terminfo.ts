import type { Vm } from '@agent-box/smolvm';

import { systemToolPath } from '@agent-box/host-platform';
import { escapeOutput } from '@agent-box/smolvm';
import { spawnSync } from 'node:child_process';

import { GUEST_ROOT_USER } from '../guest.ts';
import { notice } from '../output/terminal.ts';

/**
 * Fallback `TERM` value guaranteed to exist in the guest image when the host terminal cannot be
 * installed.
 */
const TERMINAL_FALLBACK = 'xterm-256color';

/**
 * Allows only safe, bounded terminfo entry names before passing `TERM` to `infocmp` or `tic`.
 */
const TERMINAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/u;

/**
 * Host console environment variables eligible to be forwarded into a guest terminal session.
 */
type ConsoleVariable = 'COLORTERM' | 'TERM_PROGRAM' | 'TERM_PROGRAM_VERSION' | 'LANG' | 'TZ';

/**
 * Upper bound in UTF-16 code units for each forwarded host console environment variable.
 */
const MAX_ENV_VALUE_CHARS = 256;

/**
 * Maximum time in milliseconds to wait for host `infocmp` to export a terminfo entry.
 */
const INFOCMP_TIMEOUT_MS = 3000;

/**
 * Maximum stdout buffer in bytes accepted from host `infocmp` before aborting with `ENOBUFS`.
 */
const INFOCMP_BYTES = 65_536;

/**
 * Standard macOS bundle path where Ghostty ships its custom terminfo database.
 */
const GHOSTTY_TERMINFO = '/Applications/Ghostty.app/Contents/Resources/terminfo';

/**
 * Sanitized terminal and locale environment variables forwarded into a guest session.
 */
export type TerminalEnvironment = {
  /**
   * Resolved terminal type verified to exist in the guest terminfo database.
   */
  TERM: string;

  /**
   * Guest locale: the host's `C` or `POSIX`, otherwise `C.UTF-8`.
   */
  LANG: string;

  /**
   * Host color-depth capability hint.
   */
  COLORTERM?: string;

  /**
   * Host terminal emulator identifier.
   */
  TERM_PROGRAM?: string;

  /**
   * Host terminal emulator version string.
   */
  TERM_PROGRAM_VERSION?: string;

  /**
   * Host time zone.
   */
  TZ?: string;
};

/**
 * Installs or falls back to terminfo that the VM can resolve for the host terminal.
 */
export const ensureTerminfo = (vm: Vm, os: string = process.platform): string => {
  const requested = process.env.TERM ?? TERMINAL_FALLBACK;
  const term = TERMINAL_PATTERN.test(requested) ? requested : TERMINAL_FALLBACK;
  if (vm.exec(['infocmp', '-x', term]).code === 0) {
    return term;
  }

  if (installTerminfo(vm, term, os)) {
    return term;
  }

  notice(`Terminfo for ${term} is unavailable. Using ${TERMINAL_FALLBACK}.`);
  return TERMINAL_FALLBACK;
};

/**
 * Returns a host console variable when it is set, printable and at most `MAX_ENV_VALUE_CHARS` long,
 * or undefined otherwise.
 */
const forwardedValue = (key: ConsoleVariable): string | undefined => {
  const value = process.env[key];
  return value && value.length <= MAX_ENV_VALUE_CHARS && escapeOutput(value) === value
    ? value
    : undefined;
};

/**
 * Copies bounded, printable host terminal settings and supplies the guest locale. Each field is
 * assigned by name because the natively compiled CLI cannot write record fields by a dynamic key.
 */
export const terminalEnvironment = (term: string): TerminalEnvironment => {
  const lang = forwardedValue('LANG');
  const env: TerminalEnvironment = {
    TERM: term,
    LANG: lang === 'C' || lang === 'POSIX' ? lang : 'C.UTF-8',
  };
  const colorterm = forwardedValue('COLORTERM');
  if (colorterm !== undefined) {
    env.COLORTERM = colorterm;
  }

  const program = forwardedValue('TERM_PROGRAM');
  if (program !== undefined) {
    env.TERM_PROGRAM = program;
  }

  const version = forwardedValue('TERM_PROGRAM_VERSION');
  if (version !== undefined) {
    env.TERM_PROGRAM_VERSION = version;
  }

  const zone = forwardedValue('TZ');
  if (zone !== undefined) {
    env.TZ = zone;
  }

  return env;
};

/**
 * Compiles the host terminfo entry into the guest database as root and verifies `infocmp` resolves
 * it.
 */
const installTerminfo = (vm: Vm, term: string, os: string): boolean => {
  const entry = hostTerminfo(term, os);
  if (!entry) {
    return false;
  }

  const result = vm.exec(['tic', '-x', '-'], { stdin: entry, user: GUEST_ROOT_USER });
  return result.code === 0 && vm.exec(['infocmp', '-x', term]).code === 0;
};

/**
 * Use the system database first. Only macOS has a supported separate Ghostty bundle.
 */
const hostTerminfo = (term: string, os: string): string | undefined => {
  const source = readTerminfo(['-x', term]);
  if (source !== undefined || os !== 'darwin') {
    return source;
  }

  return readTerminfo(['-x', '-A', GHOSTTY_TERMINFO, term]);
};

/**
 * Invokes the trusted host `/usr/bin/infocmp` with a sanitized environment and bounded output.
 * Returns `undefined` when `infocmp` is missing, times out, overflows `INFOCMP_BYTES`, or exits
 * non-zero.
 */
const readTerminfo = (args: Array<string>): string | undefined => {
  let binary: string;
  try {
    binary = systemToolPath('/usr/bin/infocmp');
  } catch {
    return undefined;
  }

  const source = spawnSync(binary, args, {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: INFOCMP_TIMEOUT_MS,
    maxBuffer: INFOCMP_BYTES,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return source.error === undefined && source.status === 0 ? source.stdout : undefined;
};
