import type { Repository } from '@agent-box/git';
import type { Vm } from '@agent-box/smolvm';

import { inspectRepository, taskRef } from '@agent-box/git';
import { GUEST_CLI_PATH } from '@agent-box/guest';
import { resolveGuestTestCommand } from '@agent-box/guest/testing';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GUEST_WORK_DIR } from '../guest.ts';

const HOST_ENVIRONMENT = {
  PATH: '/usr/bin:/bin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
};

/**
 * A fake guest backed by local directories: `/work` is the guest directory, and the
 * `/tmp/abx-git.*` directories the scripts create are real temporary directories, so the scripts
 * run unchanged. It refuses to `rm` anything it did not create.
 */
export type GuestVm = Pick<Vm, 'copyFrom' | 'copyTo' | 'exec'> & {
  /**
   * Every command the host ran in the guest, as one space-joined string per call.
   */
  readonly commands: Array<string>;
  /**
   * The scratch directories the guest created and the host asked it to remove.
   */
  readonly scratch: Array<string>;
  /**
   * The size limits the host passed when it copied a file out of the guest.
   */
  readonly copyLimits: Array<number>;
  /**
   * Makes the next command that satisfies `match` return this result instead of running.
   */
  readonly intercept: (
    match: (argv: ReadonlyArray<string>) => boolean,
    result: { code: number; stdout: string },
  ) => void;
};

/**
 * A temporary host checkout with one commit on `main`, and an empty guest working directory.
 */
export type GitWorkspace = {
  readonly root: string;
  readonly hostDir: string;
  readonly guestDir: string;
  readonly repo: Repository;
  readonly vm: GuestVm;
  readonly cleanup: () => void;
};

/**
 * Runs Git in a directory with a fixed identity and no user configuration, returning trimmed
 * stdout.
 */
export const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
  const result = spawnSync('/usr/bin/git', [...args], {
    cwd,
    env: HOST_ENVIRONMENT,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }

  return result.stdout.trim();
};

/**
 * Creates a host repository with one tracked file, plus an empty directory standing in for /work.
 */
export const createGitWorkspace = (): GitWorkspace => {
  const root = mkdtempSync(join(tmpdir(), 'abx-boxes-git-'));
  const hostDir = join(root, 'host');
  const guestDir = join(root, 'guest');
  mkdirSync(guestDir);
  runGit(root, ['init', '-q', '--initial-branch=main', hostDir]);
  writeFileSync(join(hostDir, 'tracked.txt'), 'base\n');
  runGit(hostDir, ['add', '--all']);
  runGit(hostDir, ['commit', '-qm', 'base']);
  return {
    root,
    hostDir,
    guestDir,
    repo: inspectRepository(hostDir),
    vm: guestVm(guestDir),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

/**
 * Commits a change to the task branch inside the fake guest, the way an agent would.
 */
export const commitInGuest = (
  workspace: GitWorkspace,
  box: string,
  file: string,
  content: string,
): string => {
  const { guestDir } = workspace;
  writeFileSync(join(guestDir, file), content);
  runGit(guestDir, ['add', '--all']);
  runGit(guestDir, ['commit', '-qm', `change ${file}`]);
  return runGit(guestDir, ['rev-parse', `${taskRef(box)}^{commit}`]);
};

type Interception = {
  match: (argv: ReadonlyArray<string>) => boolean;
  result: { code: number; stdout: string };
};

const takeInterception = (
  interceptions: Array<Interception>,
  argv: ReadonlyArray<string>,
): { code: number; stdout: string; stderr: string } | undefined => {
  const index = interceptions.findIndex((entry) => entry.match(argv));
  if (index < 0) {
    return undefined;
  }

  const [entry] = interceptions.splice(index, 1);
  return { code: entry?.result.code ?? 1, stdout: entry?.result.stdout ?? '', stderr: '' };
};

const resolveExecCommand = (argv: ReadonlyArray<string>) =>
  argv.includes(GUEST_CLI_PATH)
    ? resolveGuestTestCommand(argv)
    : { program: argv[0] ?? '', args: argv.slice(1) };

const guestVm = (guestDir: string): GuestVm => {
  const commands: Array<string> = [];
  const scratch: Array<string> = [];
  const created = new Set<string>();
  const copyLimits: Array<number> = [];
  const interceptions: Array<Interception> = [];
  return {
    commands,
    scratch,
    copyLimits,
    intercept: (match, result) => {
      interceptions.push({ match, result });
    },
    exec: (argv, options) => {
      commands.push(argv.join(' '));
      const intercepted = takeInterception(interceptions, argv);
      if (intercepted) {
        return intercepted;
      }

      if (argv[0] === 'rm') {
        const target = argv.at(-1) ?? '';
        if (!created.has(target)) {
          return { code: 1, stdout: '', stderr: 'refused: not a scratch directory the guest made' };
        }

        scratch.push(target);
      }

      const { program, args } = resolveExecCommand(argv);
      const result = spawnSync(program, args, {
        cwd: options?.cwd === GUEST_WORK_DIR ? guestDir : options?.cwd,
        env: HOST_ENVIRONMENT,
        encoding: 'utf8',
      });
      if (argv[0] === 'mktemp' && result.status === 0) {
        created.add(result.stdout.trim());
      }

      return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
    copyTo: (source, destination) => copyFileSync(source, destination),
    copyFrom: (source, destination, limitBytes) => {
      copyLimits.push(limitBytes);
      copyFileSync(source, destination);
    },
  };
};
