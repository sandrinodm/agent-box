import { codex } from '@agent-box/agent-codex';
import { detectHostTarget } from '@agent-box/host-platform';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Command, CommandContext } from './command.ts';

import { makeBackend } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { LOCK } from '../lock.fixture.ts';
import { parseArgs } from './flags.ts';
import { imageCommand } from './image.ts';
import { parseJsonOutput } from './json.fixture.ts';
import { UsageError } from './usage-error.ts';

const unavailable = (): never => {
  throw new Error('The image command used a host service it does not need.');
};

const CONTEXT: CommandContext = {
  commands: [imageCommand],
  lock: { acquire: unavailable, release: unavailable },
  dispatch: unavailable,
  openHost: unavailable,
  replace: unavailable,
};

const build: Command =
  imageCommand.subcommands?.find((entry) => entry.name === 'build') ?? expect.unreachable();

const runImage = (argv: Array<string>): number =>
  imageCommand.run(parseArgs(argv, { command: 'image', flags: imageCommand.flags }), CONTEXT);

const runBuild = (argv: Array<string>): number =>
  build.run(parseArgs(argv, { command: 'image build', flags: build.flags }), CONTEXT);

const thrown = (action: () => number): Error => {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }

  return expect.unreachable('Expected the command to throw an error.');
};

describe('imageCommand', () => {
  it('shows that no image is installed when run bare, without creating the home', () => {
    withHome((home) => {
      expect(printedBy(() => runImage([]))).toContain('No base image is installed.');
      expect(parseJsonOutput(printedBy(() => runImage(['--json'])))).toEqual({
        present: false,
        guestArch: null,
        metadataVersion: null,
        artifactDigest: null,
        template: null,
        agents: [],
        digest: null,
      });
      expect(existsSync(home)).toBe(false);
    });
  });

  it('shows the installed image and the agents it contains', () => {
    withHome((home) => {
      openHome();
      mkdirSync(join(home, 'images'), { mode: 0o700 });
      const metadata = {
        version: 2,
        directory: 'template-abc123',
        digest: 'b'.repeat(64),
        selection: `${codexInstall()},unknown-tool@1.0.0:abc`,
        guestArch: 'arm64',
        artifactDigest: 'c'.repeat(64),
      };
      writeFileSync(join(home, 'images', 'current.json'), JSON.stringify(metadata));
      expect(parseJsonOutput(printedBy(() => runImage(['--json'])))).toEqual({
        present: true,
        guestArch: 'arm64',
        metadataVersion: 2,
        artifactDigest: 'c'.repeat(64),
        template: 'template-abc123',
        agents: ['codex'],
        digest: 'b'.repeat(64),
      });
      expect(printedBy(() => runImage([]))).toContain('codex');
    });
  });

  it('rejects an unknown subcommand as a usage error that names the usage', () => {
    const error = thrown(() => runImage(['buidl']));
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message).toBe(
      'Unknown image subcommand "buidl". Did you mean build? Use abx image build [--rebuild] [agent...].',
    );
  });

  it('gives no suggestion for a subcommand far from build', () => {
    expect(thrown(() => runImage(['pull'])).message).toBe(
      'Unknown image subcommand "pull". Use abx image build [--rebuild] [agent...].',
    );
  });

  it('rejects an unknown agent before opening any host service', () => {
    const error = thrown(() => runBuild(['codx']));
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message.startsWith('Unknown agent "codx". Did you mean codex? Choose from ')).toBe(
      true,
    );
    expect(error.message).toContain('claude');
    expect(error.message.endsWith('.')).toBe(true);
  });

  it('names every agent when none is close to the typed one', () => {
    const error = thrown(() => runBuild(['claude', 'nonexistent-agent']));
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message.startsWith('Unknown agent "nonexistent-agent". Choose from ')).toBe(true);
  });

  it('prints the reused image as JSON when an intact matching image exists', () => {
    withHome((home) => {
      openHome();
      const directory = join(home, 'images', 'template-abc123');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const pack = 'a pack';
      writeFileSync(join(directory, 'base.smolmachine'), pack);
      const digest = createHash('sha256').update(pack).digest('hex');
      const selection = currentCodexInstall();
      const artifactDigest = '0ecb546d89742ba9ba5af5b847e187e6ab424b8fc18574dbba88f4fc600ba4f9';
      const metadata = {
        version: 2,
        directory: 'template-abc123',
        digest,
        selection,
        guestArch: 'arm64',
        artifactDigest,
      };
      writeFileSync(join(home, 'images', 'current.json'), JSON.stringify(metadata));
      const context: CommandContext = {
        ...CONTEXT,
        openHost: () => ({
          home,
          target: detectHostTarget('darwin', 'arm64'),
          backend: makeBackend([], []),
          lock: LOCK,
        }),
      };
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const printed = printedBy(() =>
          build.run(
            parseArgs(['codex', '--json'], { command: 'image build', flags: build.flags }),
            context,
          ),
        );
        expect(readFileSync(join(home, 'images', 'current.json'), 'utf8')).toBe(
          JSON.stringify(metadata),
        );
        expect(parseJsonOutput(printed)).toEqual({
          template: 'template-abc123',
          digest,
          agents: ['codex'],
          reused: true,
          guestArch: 'arm64',
          metadataVersion: 2,
          artifactDigest,
        });
      } finally {
        error.mockRestore();
      }
    });
  });

  it('rejects an unknown flag when parsing the build arguments', () => {
    expect(() => parseArgs(['--bogus'], { command: 'image build', flags: build.flags })).toThrow(
      UsageError,
    );
  });
});

/**
 * The install identity an image records for codex, at a version other than the current pin.
 */
function codexInstall(): string {
  return codex.install.arm64.kind === 'npm'
    ? `${codex.install.arm64.packageName}@0.0.1`
    : 'codex@0.0.1:x';
}

/**
 * The install identity an image records for the pinned codex.
 */
function currentCodexInstall(): string {
  return codex.install.arm64.kind === 'npm'
    ? `${codex.install.arm64.packageName}@${codex.install.version}`
    : codexInstall();
}

const withHome = (test: (home: string) => void): void => {
  const home = join(mkdtempSync(join(tmpdir(), 'abx-image-command-')), 'abx-home');
  const saved = process.env.ABX_HOME;
  process.env.ABX_HOME = home;
  try {
    test(home);
  } finally {
    if (saved === undefined) {
      delete process.env.ABX_HOME;
    } else {
      process.env.ABX_HOME = saved;
    }

    rmSync(dirname(home), { recursive: true, force: true });
  }
};

const printedBy = (action: () => number): string => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    expect(action()).toBe(0);
    return log.mock.calls.map(([line]) => String(line)).join('\n');
  } finally {
    log.mockRestore();
  }
};
