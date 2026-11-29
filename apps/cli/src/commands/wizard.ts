import { findRepository, taskRef } from '@agent-box/git';

import type { Box } from '../boxes/state.ts';
import type { Platform } from '../platform/requirements.ts';
import type { Command, CommandContext } from './command.ts';
import type { AuthRouteStatus } from './wizard/auth-choices.ts';
import type { WizardTty } from './wizard/tty.ts';
import type { WizardBox, WizardMode, WizardOutcome, WizardReadiness } from './wizard/types.ts';

import { resolveWorkspace as findWorkspace } from '../boxes/host.ts';
import { BRANCH_REF_PREFIX } from '../boxes/names.ts';
import { listBoxes } from '../boxes/state.ts';
import { checkHome } from '../home.ts';
import { formatError } from '../output/errors.ts';
import { usesColor } from '../output/style.ts';
import { missingBoxRequirement } from '../platform/command-requirements.ts';
import { currentPlatform, inspectRequirements } from '../platform/requirements.ts';
import { readReadiness } from '../status/readiness.ts';
import { readMarker } from '../workspaces/marker.ts';
import { NO_GIT_FLAG } from './command.ts';
import { UsageError } from './usage-error.ts';
import { createWizard } from './wizard/model.ts';
import { KEY_CLICK } from './wizard/tty.ts';
import { renderWizard } from './wizard/view.ts';

/**
 * Default invocation synopsis for `abx wizard`, shared by help usage and examples.
 */
const WIZARD_USAGE = 'abx wizard';

/**
 * Forced-scratch invocation synopsis, shared by help usage, notes, examples, and checkout warnings.
 */
const SCRATCH_WIZARD_USAGE = `abx ${NO_GIT_FLAG} wizard`;

/**
 * The workspace the wizard works in and what was read from the host before the first draw.
 */
type Workspace = {
  /**
   * The workspace kind.
   */
  mode: WizardMode;

  /**
   * Install hint or detail for the first missing required host dependency; overrides `warning` in
   * the wizard banner when present.
   */
  dependencyHint?: string | undefined;

  /**
   * Why the checkout cannot hold boxes, shown on pages that need it.
   */
  warning?: string;

  /**
   * The directory chosen with -C, which previews repeat.
   */
  directory?: string | undefined;

  /**
   * Readiness for badges, or undefined to show none.
   */
  readiness?: WizardReadiness | undefined;

  /**
   * The saved boxes for the picker, or undefined to ask for a box name.
   */
  boxes?: ReadonlyArray<WizardBox> | undefined;
};

/**
 * What the wizard reads from the host. Missing fields could not be read.
 */
type HostReading = Pick<Workspace, 'readiness' | 'boxes' | 'dependencyHint'>;

/**
 * Readiness for badges, and whether smolvm can be asked for machine states.
 */
type ReadinessReading = {
  /**
   * Install hint or failure detail for the first missing required box dependency, or undefined when
   * all required host dependencies are satisfied.
   */
  dependencyHint?: string;

  /**
   * Readiness, or undefined when smolvm is unusable or the image metadata is damaged.
   */
  readiness?: WizardReadiness;

  /**
   * Whether smolvm passed its version check.
   */
  supported: boolean;
};

/**
 * Guides someone to a concrete CLI invocation and requires confirmation to run it.
 */
export const wizardCommand: Command = {
  /**
   * Command verb invoked as `abx wizard`.
   */
  name: 'wizard',

  /**
   * One-line description rendered in command listings and `abx help wizard`.
   */
  summary: 'Choose a common task, preview its command, and optionally run it.',

  /**
   * Invocation synopses for normal and forced-scratch wizard sessions.
   */
  usage: [WIZARD_USAGE, SCRATCH_WIZARD_USAGE],

  /**
   * `abx wizard` accepts no command-specific flags; global flags are parsed earlier.
   */
  flags: [],

  /**
   * Always requires an interactive TTY; dispatch rejects non-interactive callers.
   */
  terminal: 'always',

  /**
   * Help notes explaining Git vs scratch behavior, keyboard/mouse navigation, and confirmation.
   */
  notes: [
    'In a Git checkout, new boxes start from the current commit.',
    'Outside Git, new scratch boxes start with an empty guest /work. Host files stay on the host.',
    `Use ${SCRATCH_WIZARD_USAGE} to work with scratch boxes from inside a Git checkout.`,
    'The wizard requires an interactive terminal.',
    'Move with the arrow keys or scroll wheel. Choose a menu item with Enter or a click.',
    'Press Esc to go back, q to quit from a menu, or Ctrl-C to quit from any screen.',
    'Clicking a preview option focuses it. Press Enter to confirm your choice.',
    'Print command prints the command and exits. Run command executes it.',
    'For scripts and coding agents, run abx help --json.',
  ],

  /**
   * Example invocations shown at the end of `abx help wizard`.
   */
  examples: [WIZARD_USAGE, SCRATCH_WIZARD_USAGE],

  /**
   * Rejects positional arguments, resolves host readiness and workspace boxes, and runs the wizard.
   */
  run: (args, context) => {
    const { terminal, dispatch, scratch, directory } = context;
    if (args.positionals.length > 0) {
      throw new UsageError('Use abx wizard by itself. See abx help wizard.');
    }

    return runWizard(terminal, dispatch, () => {
      const workspace = wizardWorkspace(scratch);
      return { ...workspace, ...readWizardHost(context, workspace.mode), directory };
    });
  },
};

/**
 * Restores the terminal before printing the command or dispatching confirmed argv.
 */
export function runWizard(
  terminal: WizardTty | undefined,
  dispatch: CommandContext['dispatch'],
  resolveWorkspace: () => Workspace = wizardWorkspace,
): number {
  if (terminal === undefined || !terminal.begin()) {
    throw new Error('abx wizard requires a terminal. Use abx help or abx help --json.');
  }

  let result: WizardOutcome;
  try {
    result = promptWizard(terminal, resolveWorkspace());
  } finally {
    terminal.end();
  }

  if (result === 'cancel') {
    terminal.write('Cancelled.\n');
    return 0;
  }

  terminal.write(result.command + '\n');
  if (result.kind === 'keep') {
    return 0;
  }

  const { args, boxConstraint } = result;
  return boxConstraint === undefined ? dispatch(args) : dispatch(args, boxConstraint);
}

/**
 * The workspace kind for the current folder, with a warning when its checkout cannot hold boxes.
 */
function wizardWorkspace(forceScratch = false): Workspace {
  if (forceScratch) {
    return { mode: 'forced-scratch' };
  }

  try {
    const repo = findRepository(process.cwd());
    return { mode: repo === null ? 'scratch' : 'git' };
  } catch (error) {
    return {
      mode: 'git',
      warning: formatError(error) + ' For a scratch box, use ' + SCRATCH_WIZARD_USAGE + '.',
    };
  }
}

/**
 * Reads readiness and the workspace's boxes once, before the first draw. Creates nothing, prints
 * nothing and never throws: what cannot be read is left out, and the wizard shows less.
 */
export function readWizardHost(
  context: Pick<CommandContext, 'scratch' | 'openHost' | 'platform'>,
  mode: WizardMode,
): HostReading {
  let home: string;
  try {
    home = checkHome();
  } catch {
    return {};
  }

  const { readiness, supported, dependencyHint } = wizardReadiness(
    home,
    context.platform ?? currentPlatform(),
  );
  return { readiness, dependencyHint, boxes: wizardBoxes(home, context, mode, supported) };
}

/**
 * Readiness without badges when smolvm is unusable or the image metadata is damaged.
 */
function wizardReadiness(home: string, platform: Platform): ReadinessReading {
  try {
    const { requirements, image, agents } = readReadiness({
      home,
      platform: inspectRequirements(platform),
      workspace: () => null,
    });
    const missing = missingBoxRequirement(requirements);
    if (missing !== undefined) {
      return { supported: false, dependencyHint: missing.hint ?? missing.detail };
    }

    if (image === null) {
      return { supported: true };
    }

    const ready = agents.filter((agent) => agent.ready).map((agent) => agent.name);
    const auth = Object.fromEntries(agents.map((agent) => [agent.name, routeStatuses(agent.auth)]));
    return {
      supported: true,
      readiness: { image: image.present ? image.agents : undefined, ready, auth },
    };
  } catch {
    return { supported: false };
  }
}

/**
 * The route statuses of one agent entry of `abx auth status --json`, skipping malformed ones.
 */
function routeStatuses(entry: unknown): Array<AuthRouteStatus> {
  const modes: unknown =
    typeof entry === 'object' && entry !== null && 'modes' in entry ? entry.modes : undefined;
  if (!Array.isArray(modes)) {
    return [];
  }

  return modes.flatMap((mode: unknown): Array<AuthRouteStatus> => {
    if (
      typeof mode !== 'object' ||
      mode === null ||
      !('provider' in mode && 'mode' in mode && 'access' in mode && 'status' in mode)
    ) {
      return [];
    }

    const { provider, mode: name, access, status } = mode;
    const valid =
      typeof provider === 'string' &&
      typeof name === 'string' &&
      (typeof access === 'string' || access === null) &&
      typeof status === 'string';
    return valid ? [{ provider, mode: name, access, status }] : [];
  });
}

/**
 * The saved boxes of the current workspace, with machine states from one smolvm list when smolvm is
 * usable. Undefined when the boxes cannot be read.
 */
function wizardBoxes(
  home: string,
  context: Pick<CommandContext, 'scratch' | 'openHost'>,
  mode: WizardMode,
  supported: boolean,
): Array<WizardBox> | undefined {
  try {
    const workspace = findWorkspace({ scratch: context.scratch });
    const id = readMarker(workspace.markerDirectory);
    const boxes = id === undefined ? [] : listBoxes(home, id);
    const states =
      supported && boxes.length > 0 ? machineStates(context) : new Map<string, string>();
    return boxes.map((box) => ({
      id: box.id,
      name: box.name,
      state: box.ready ? states.get(box.id) : 'incomplete',
      branch: mode === 'git' ? taskRef(box.name).slice(BRANCH_REF_PREFIX.length) : undefined,
    }));
  } catch {
    return undefined;
  }
}

/**
 * Machine states by box id, or none when smolvm cannot list its machines.
 */
function machineStates(context: Pick<CommandContext, 'openHost'>): Map<Box['id'], string> {
  try {
    const machines = context.openHost({ create: false }).backend.list();
    const entries = machines.flatMap((machine): Array<[string, string]> => {
      const id = machine.labels['agent-box.id'];
      return id ? [[id, machine.state]] : [];
    });
    return new Map(entries);
  } catch {
    return new Map<string, string>();
  }
}

/**
 * Runs the interactive wizard event loop on an initialized terminal until the user confirms an
 * action or cancels, redrawing on state changes and ignoring Run when the current frame blocks it.
 */
function promptWizard(terminal: WizardTty, workspace: Workspace): WizardOutcome {
  const { mode, warning, directory, readiness, boxes } = workspace;
  const wizard = createWizard({ mode, directory, readiness, boxes });
  const color = usesColor(1);

  /**
   * Renders the current wizard view for the terminal's current size, writes it to `terminal`, and
   * returns the frame metadata used for click hit-testing and run eligibility.
   */
  const redraw = () => {
    const frame = renderWizard(
      wizard.view(),
      { columns: terminal.columns(), rows: terminal.rows() },
      color,
      workspace.dependencyHint ?? (wizard.needsCheckout() ? warning : undefined),
    );
    terminal.write(frame.text);
    return frame;
  };
  let frame = redraw();

  for (;;) {
    const view = wizard.view();
    const key = terminal.readKey(view.kind === 'input');
    const result =
      key === KEY_CLICK
        ? wizard.selectOption(frame.optionAt(terminal.clickColumn(), terminal.clickRow()))
        : wizard.handleKey(key);
    if (result === 'redraw') {
      frame = redraw();
      continue;
    }

    if (result === 'unchanged') {
      continue;
    }

    if (result !== 'cancel' && result.kind === 'run' && !frame.canRun) {
      continue;
    }

    return result;
  }
}
