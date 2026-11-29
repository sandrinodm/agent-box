import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import type { CommandContext } from './command.ts';

import { hostHome } from '../boxes/host.ts';
import { storeBox } from '../boxes/state.fixture.ts';
import { LOCK, makeBackend, makeBox, REPO_ID, statusFor } from '../boxes/stop.fixture.ts';
import { openHome } from '../home.ts';
import { fixturePlatform } from '../platform/platform.fixture.ts';
import { registerWorkspace } from '../workspaces/workspaces.fixture.ts';
import { readWizardHost } from './wizard.ts';

let root: string;
let home: string;
let here: string;
let originalCwd: string;
/**
 * The environment variables a test changes, restored after it.
 */
type SavedEnvironment = { ABX_HOME: string | undefined; ABX_SMOLVM: string | undefined };

let saved: SavedEnvironment;

beforeEach(() => {
  originalCwd = process.cwd();
  saved = { ABX_HOME: process.env.ABX_HOME, ABX_SMOLVM: process.env.ABX_SMOLVM };
  root = realpathSync(mkdtempSync(join(tmpdir(), 'abx-wizard-host-')));
  home = join(root, 'abx-home');
  here = join(root, 'project');
  mkdirSync(here);
  process.env.ABX_HOME = home;
  process.env.ABX_SMOLVM = join(root, 'missing-smolvm');
  process.chdir(here);
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  rmSync(root, { recursive: true, force: true });
});

/**
 * A scratch context whose smolvm lists the given machines, or fails to list when given none.
 */
const context = (list: () => ReturnType<ReturnType<typeof makeBackend>['list']>) => ({
  scratch: true,
  openHost: (options?: Parameters<CommandContext['openHost']>[0]) => ({
    home: hostHome(options),
    backend: { ...makeBackend([], []), list },
    lock: LOCK,
  }),
});

const failingList = () => {
  throw new Error('smolvm list failed');
};

describe('readWizardHost', () => {
  it('creates no home or marker and shows no badges when smolvm is unusable', () => {
    const reading = readWizardHost(context(failingList), 'forced-scratch');
    expect(reading).toEqual({
      readiness: undefined,
      boxes: [],
      dependencyHint: expect.stringContaining('SHA-256'),
    });
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(here)).toEqual([]);
  });

  it.each(['x86_64', 'arm64'])('shows the matching smolvm archive on Linux %s', (arch) => {
    const platform = fixturePlatform('linux', arch, 1500, {
      backend: () => ({ binary: null, version: null, supported: false, error: 'missing smolvm' }),
    });
    const reading = readWizardHost({ ...context(failingList), platform }, 'forced-scratch');
    expect(reading.dependencyHint).toContain(`smolvm-1.37.0-linux-${arch}.tar.gz`);
    expect(reading.boxes).toEqual([]);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(here)).toEqual([]);
  });

  it('leaves everything out when the home cannot be used', () => {
    process.env.ABX_HOME = 'relative';
    expect(readWizardHost(context(failingList), 'forced-scratch')).toEqual({});
  });

  it('still lists boxes, without states, when smolvm cannot list machines', () => {
    openHome();
    registerWorkspace(home, here, 'scratch', REPO_ID);
    const box = storeBox(home, { ...makeBox('alpha'), ready: true });
    const failed = readWizardHost(
      { ...context(failingList), platform: fixturePlatform() },
      'forced-scratch',
    );
    expect(failed).toMatchObject({ readiness: { image: undefined, ready: [] } });
    expect(failed.boxes).toEqual([
      { id: box.id, name: 'alpha', state: undefined, branch: undefined },
    ]);
    expect(failed.readiness?.auth?.['claude']).toContainEqual({
      provider: 'anthropic',
      mode: 'api-key',
      access: 'masked',
      status: 'unverified',
    });

    const listed = readWizardHost(
      {
        ...context(() => [statusFor(box)]),
        platform: fixturePlatform('darwin', 'arm64', 501, {
          executable: (path) => path === '/usr/bin/sqlite3',
        }),
      },
      'forced-scratch',
    );
    expect(listed.boxes).toEqual([
      { id: box.id, name: 'alpha', state: 'running', branch: undefined },
    ]);
  });
});
