import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tty from 'node:tty';
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('node:tty', { spy: true });

import { runCli } from './app.ts';
import { UsageError } from './commands/usage-error.ts';
import { classify, formatError } from './output/errors.ts';
import { fixturePlatform } from './platform/platform.fixture.ts';

const unavailable = (): never => {
  throw new Error('The test accessed native host services.');
};
const NATIVE = {
  spawnWorker: unavailable,
  replace: unavailable,
  lock: { acquire: unavailable, release: unavailable },
};

describe('runCli', () => {
  it('prints the package version for --version and -V', () => {
    const [long, short] = [['--version'], ['-V']].map((args) => captured(args).output);
    expect(long).toMatch(/^abx \d+\.\d+\.\d+/u);
    expect(short).toBe(long);
  });

  it('prints image help for abx image --help and reports option typos as options', () => {
    const image = captured(['image', '--help']);
    expect(image.status).toBe(0);
    expect(image.output).toContain('abx image build [--rebuild] [agent...]');
    expect(() => runCli(['image', 'build', '--rebuil'], NATIVE, fixturePlatform())).toThrow(
      'Unknown option "--rebuil" for abx image build. Did you mean --rebuild?',
    );
    expect(() => runCli(['image', 'build', 'cladue'], NATIVE, fixturePlatform())).toThrow(
      'Unknown agent "cladue". Did you mean claude?',
    );
  });

  it('refuses a command that always needs a terminal without one, with needs-terminal', () => {
    const isatty = vi.spyOn(tty, 'isatty').mockReturnValue(false);
    try {
      let thrown: unknown;
      try {
        runCli(['wizard'], NATIVE, fixturePlatform());
      } catch (error) {
        thrown = error;
      }

      expect(classify(thrown).code).toBe('needs-terminal');
      expect(formatError(thrown).startsWith('abx wizard needs an interactive terminal.')).toBe(
        true,
      );
    } finally {
      isatty.mockRestore();
    }
  });

  it('suggests a close command and resolves aliases and short flags', () => {
    expect(() => runCli(['lst'], NATIVE, fixturePlatform())).toThrow(
      'Unknown command "lst". Did you mean ls?',
    );
    expect(() => runCli(['lst'], NATIVE, fixturePlatform())).toThrow(UsageError);
    expect(captured(['list', '--help']).output).toBe(captured(['help', 'ls']).output);
    expect(() => runCli(['ls', '-a', 'box'], NATIVE, fixturePlatform())).toThrow(
      'Choose a box name or --all.',
    );
  });

  it('finds a subcommand after global options', () => {
    const directory = mkdtempSync(join(tmpdir(), 'abx-subcommand-'));
    const original = process.cwd();
    try {
      expect(captured(['image', '-C', directory, '--help']).output).toContain('abx image build');
      expect(captured(['image', '-C', directory, 'build', '--help']).output).toBe(
        captured(['help', 'image', 'build']).output,
      );
      expect(() =>
        runCli(['image', '-C', directory, 'build', '--rebuil'], NATIVE, fixturePlatform()),
      ).toThrow('for abx image build');
    } finally {
      process.chdir(original);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not take --no-git from an option value position', () => {
    expect(() => runCli(['shell', '--session', '--no-git'], NATIVE, fixturePlatform())).toThrow(
      '--session requires a value.',
    );
  });

  it('changes directory for -C before running the command', () => {
    const directory = mkdtempSync(join(tmpdir(), 'abx-directory-'));
    const link = join(directory, 'symlink');
    const target = mkdtempSync(join(directory, 'target-'));
    symlinkSync(target, link);
    const original = process.cwd();
    try {
      expect(captured(['-C', directory, 'help', 'ls']).status).toBe(0);
      expect(process.cwd()).toBe(realpathSync(directory));
      expect(captured(['-C', link, 'help', 'ls']).status).toBe(0);
      expect(process.cwd()).toBe(realpathSync(target));
      expect(() =>
        runCli(['-C', join(directory, 'missing'), 'ls'], NATIVE, fixturePlatform()),
      ).toThrow('is not a directory.');
      expect(() =>
        runCli(['-C', directory, 'ls', '-C', directory], NATIVE, fixturePlatform()),
      ).toThrow('-C can be given only once.');
    } finally {
      process.chdir(original);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('re-probes the backend on TUI refresh instead of memoizing across the session', () => {
    const root = mkdtempSync(join(tmpdir(), 'abx-tui-probe-'));
    const home = join(root, 'home');
    const workspace = mkdtempSync(join(root, 'work-'));
    const originalCwd = process.cwd();
    const originalHome = process.env.ABX_HOME;
    const keys = ['R'.charCodeAt(0), 'q'.charCodeAt(0)];
    let cursor = 0;
    const base = fixturePlatform();
    let probeCalls = 0;
    const platform = {
      ...base,
      probes: {
        ...base.probes,
        backend: (target: Parameters<typeof base.probes.backend>[0]) => {
          probeCalls += 1;
          return base.probes.backend(target);
        },
      },
    };
    const isatty = vi.spyOn(tty, 'isatty').mockReturnValue(true);
    try {
      process.env.ABX_HOME = home;
      process.chdir(workspace);
      const status = runCli(
        ['tui'],
        {
          ...NATIVE,
          terminal: {
            begin: () => true,
            end: () => undefined,
            readKey: () => keys[cursor++] ?? 'q'.charCodeAt(0),
            columns: () => 100,
            rows: () => 28,
            clickColumn: () => 0,
            clickRow: () => 0,
            write: () => undefined,
          },
        },
        platform,
      );
      expect(status).toBe(0);
      expect(probeCalls).toBeGreaterThanOrEqual(2);
    } finally {
      isatty.mockRestore();
      process.chdir(originalCwd);
      if (originalHome === undefined) {
        delete process.env.ABX_HOME;
      } else {
        process.env.ABX_HOME = originalHome;
      }

      rmSync(root, { recursive: true, force: true });
    }
  });
});

type CapturedCli = {
  status: number;
  output: string;
};

function captured(args: Array<string>): CapturedCli {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const status = runCli(args, NATIVE, fixturePlatform());
    return { status, output: log.mock.calls.map(([line]) => String(line)).join('\n') };
  } finally {
    log.mockRestore();
  }
}
