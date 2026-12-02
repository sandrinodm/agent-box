import type { AgentAdapter, AgentConversation } from '@agent-box/agent-api';
import type { AuthAccess } from '@agent-box/auth';
import type { NetworkMode } from '@agent-box/network';
import type { Invocation, Vm } from '@agent-box/smolvm';

import { bindsCredential, GUEST_HOME } from '@agent-box/agent-api';
import { selectedMode } from '@agent-box/auth';
import { ImageError, installedAgents, readImageStatus } from '@agent-box/images';
import { isatty } from 'node:tty';

import type { ReplaceProcess, RunProcess } from '../sessions/handoff.ts';
import type { SessionFarewell } from '../sessions/terminal.ts';
import type { ExpectedWorkspaceTarget } from './expected-workspace.ts';
import type { BoxContext, Host, HostOptions, Workspace } from './host.ts';
import type { Box } from './state.ts';

import { GUEST_WORK_DIR } from '../guest.ts';
import { getStateHome } from '../home.ts';
import { CliError } from '../output/cli-error.ts';
import { recordDiagnostic } from '../output/diagnostics.ts';
import { beginActivity, endActivity, step } from '../output/progress.ts';
import { paint, theme, usesColor } from '../output/style.ts';
import { notice } from '../output/terminal.ts';
import { handoff, isTerminal, runAndWait } from '../sessions/handoff.ts';
import { prepareCommand, prepareTerminal } from '../sessions/terminal.ts';
import { boxCommand, shellWord } from './command-hint.ts';
import { boxEnvironment } from './credentials/box-access.ts';
import { verifiedBoxBindings } from './credentials/box-credentials.ts';
import { assertExpectedMarker, assertExpectedWorkspace } from './expected-workspace.ts';
import { createBoxWorkspace, repoContext, resolveWorkspace } from './host.ts';
import { openOrCreateBox } from './lifecycle.ts';
import { defaultBoxName } from './names.ts';
import { assertCreatable, missingLaunchBox, noManagedBoxes, resolveBoxName } from './selection.ts';
import { readBox, withBoxLock, writeBox } from './state.ts';

/**
 * POSIX file descriptor for standard error, used to check whether terminal color and notices should
 * be emitted.
 */
const STDERR = 2;

/**
 * Options needed to prepare a box launch, including verbatim guest argv. A new box whose name is in
 * `reservedNames` (command or agent names) gets a warning, because it reads like a command.
 */
export type LaunchOptions = {
  /**
   * CLI command and agent names that trigger a disambiguation warning when chosen for a new box.
   */
  reservedNames?: ReadonlyArray<string>;

  /**
   * Explicit box name requested by the user, or `undefined` to select the sole existing box or
   * derive a default name.
   */
  name?: string;

  /**
   * Requested network egress mode (`off` or `restricted`) when creating a box or confirming an
   * existing box's policy.
   */
  network?: NetworkMode;

  /**
   * Additional egress hostnames passed via `--allow`.
   */
  allowedHosts: Array<string>;

  /**
   * Explicit list of agent IDs granted authority in the box.
   */
  agents?: Array<string>;

  /**
   * Shared guest login profile name requested for the box.
   */
  loginProfile?: string;

  /**
   * Explicit host authentication access mode override.
   */
  access?: AuthAccess;

  /**
   * Explicit `--connectors` (true) or `--no-connectors` (false) for a new box's agent.
   */
  connectors?: boolean;

  /**
   * Named dtach session to attach to or create; defaults to the launched program name.
   */
  session?: string;

  /**
   * Runs the guest command or shell as UID/GID `0:0` with `HOME=/root` instead of the agent user.
   */
  root: boolean;

  /**
   * Forces non-interactive one-shot execution even when standard I/O is attached to a terminal.
   */
  noTty: boolean;

  /**
   * Forces scratch-directory workspace resolution instead of discovering an enclosing Git
   * repository.
   */
  scratch?: boolean | undefined;

  /**
   * Whether a missing box may be created. Defaults to true; false fails with `no-box` instead.
   */
  create?: boolean;

  /**
   * Workspace and checkout confirmed in the TUI. The launch must create a new box there.
   */
  createTarget?: ExpectedWorkspaceTarget | undefined;

  /**
   * Verbatim guest command or agent arguments passed after `--` or the agent subcommand.
   */
  command: Array<string>;
};

/**
 * The host services a launch needs: opening the host on demand, replacing the CLI process for an
 * interactive session, and running a one-shot command to completion. Tests replace the runner and
 * the terminal check; they default to `runAndWait` and `isTerminal`.
 */
export type LaunchServices = {
  /**
   * Opens the host state and VM backend. Called with `{ create: false }` during read-only preflight
   * and without options when creating a new workspace or box.
   */
  openHost: (options?: HostOptions) => Host;

  /**
   * Replaces the current CLI process with the prepared interactive VM invocation.
   */
  replace: ReplaceProcess;

  /**
   * Runs a one-shot invocation to completion and returns its status.
   */
  run?: RunProcess;

  /**
   * Whether standard input and output are a terminal a session can attach to.
   */
  hasTerminal?: () => boolean;
};

/**
 * Resolved launch parameters passed from `launchBox` into lock-guarded preparation.
 */
type Launch = {
  /**
   * Agent adapter being launched, or `undefined` for a plain shell or command.
   */
  agent: AgentAdapter | undefined;

  /**
   * Whether this launch attaches interactively to a terminal rather than running one-shot.
   */
  interactive: boolean;

  /**
   * Raw launch options supplied by the caller.
   */
  options: LaunchOptions;
};

/**
 * Opens a box and hands off its agent or shell after the preparation lock has been released. An
 * interactive session replaces the CLI process; a one-shot command runs as a child, and its status
 * is returned, so a failure abx reports stays distinguishable from the guest's own status.
 */
export const launchBox = (
  services: LaunchServices,
  options: LaunchOptions,
  agent?: AgentAdapter,
): number => {
  const { openHost, replace, run = runAndWait, hasTerminal = isTerminal } = services;
  // Give an invalid state path priority without creating directories or opening the VM backend.
  getStateHome();
  const interactive = resolveInteractive(options, agent, hasTerminal);
  recordDiagnostic({
    event: 'launch-request',
    program: agent?.id ?? 'shell',
    interactive,
    root: options.root,
  });
  requireShellTerminal(options, agent, interactive);

  const workspace = resolveWorkspace(options);
  if (options.createTarget !== undefined) {
    assertExpectedWorkspace(workspace, options.createTarget);
  }

  const target = findLaunchBox(openHost({ create: false }), workspace, options, agent);
  const ctx =
    target.ctx ??
    createBoxWorkspace(openHost(), workspace, {
      known: target.known,
      expectedWorkspace: options.createTarget,
    });
  const { name } = target;
  warnReservedName(name, target.exists, options.reservedNames);

  const launch = { agent, interactive, options };
  beginActivity(activityLabel(agent, options.root), name);
  step(`Open ${name}`, { transient: true });
  const invocation = withBoxLock(ctx.lock, ctx.home, { workspaceId: ctx.workspaceId, name }, () => {
    assertCreatable(ctx, name, options, workspace.markerDirectory);
    return prepareLaunch(ctx, name, launch);
  });
  announceScratchBox(ctx, name, interactive, options.command);

  recordDiagnostic({ event: 'guest-launch', interactive });
  return interactive ? handoff(invocation, replace) : run(invocation);
};

/**
 * Whether a launch attaches interactively: an agent or a bare shell, with a terminal and without
 * `--no-tty`.
 */
const resolveInteractive = (
  options: LaunchOptions,
  agent: AgentAdapter | undefined,
  hasTerminal: () => boolean,
): boolean => {
  const terminal = options.command.length === 0 || agent !== undefined;
  return terminal && !options.noTty && hasTerminal();
};

/**
 * Throws `needs-terminal` for a bare shell that cannot attach. Called after the launch request is
 * recorded, so the diagnostics log still shows the refused attempt.
 */
const requireShellTerminal = (
  options: LaunchOptions,
  agent: AgentAdapter | undefined,
  interactive: boolean,
): void => {
  if (!agent && options.command.length === 0 && !interactive) {
    throw new CliError('needs-terminal', 'An interactive shell needs a terminal.', {
      hint: 'Use -- COMMAND for one-shot mode.',
    });
  }
};

/**
 * Emits a notice when creating a new box whose name collides with a CLI command or agent name.
 */
const warnReservedName = (
  name: string,
  exists: boolean,
  reservedNames: ReadonlyArray<string> | undefined,
): void => {
  if (exists) {
    return;
  }

  const warning = reservedNameWarning(name, reservedNames ?? []);
  if (warning !== undefined) {
    notice(warning);
  }
};

/**
 * Returns the short progress label shown while opening a box for an agent or shell.
 */
const activityLabel = (agent: AgentAdapter | undefined, root: boolean): string =>
  agent?.id ?? (root ? 'Root shell' : 'Shell');

/**
 * Prints the scratch-box working directory banner before attaching to an interactive scratch
 * session on a terminal stderr.
 */
const announceScratchBox = (
  ctx: BoxContext,
  name: string,
  interactive: boolean,
  command: ReadonlyArray<string>,
): void => {
  if (ctx.repo === null && interactive && command.length === 0 && isatty(STDERR)) {
    notice(`Scratch box ${name} · /work`);
  }
};

/**
 * The box a launch opens: its name, whether it exists, and the opened workspace when the workspace
 * already has a marker and a registry entry.
 */
type LaunchTarget = {
  /**
   * The selected or derived box name.
   */
  name: string;

  /**
   * Whether the box already exists.
   */
  exists: boolean;

  /**
   * The opened workspace, set only when the box exists.
   */
  ctx: BoxContext | undefined;

  /**
   * Whether the workspace was already registered, so opening it again must not repeat its warning.
   */
  known: boolean;
};

/**
 * Selects the launch's box without writing anything: the home, the workspace marker and the
 * registry stay as they are. A box that does not exist fails with `no-box` when creation is off,
 * and otherwise needs an installed image that contains the agent, checked before anything is
 * written. A known workspace's context is returned only when the box exists, so creation reopens
 * the workspace for writing.
 */
const findLaunchBox = (
  host: Host,
  workspace: Workspace,
  options: LaunchOptions,
  agent: AgentAdapter | undefined,
): LaunchTarget => {
  const create = options.create ?? true;
  const known = repoContext(host, { create: false, workspace });
  if (known !== undefined && options.createTarget !== undefined) {
    assertExpectedMarker(options.createTarget, known.workspaceId);
  }

  const name =
    known === undefined
      ? unknownWorkspaceBox(workspace, options.name, create)
      : resolveBoxName(known, options.name, { create });
  const exists = known !== undefined && readBox(host.home, known.workspaceId, name) !== undefined;
  recordDiagnostic({
    event: 'box-selected',
    box: name,
    workspace: workspace.kind,
    exists,
    allowCreate: create,
  });
  if (exists) {
    return { name, exists, ctx: known, known: true };
  }

  if (!create) {
    throw missingLaunchBox(name, workspace.kind);
  }

  preflightImage(host.home, agent);
  return { name, exists, ctx: undefined, known: known !== undefined };
};

/**
 * Names the box of a workspace that has no marker or registry entry, and so no boxes.
 */
const unknownWorkspaceBox = (
  workspace: Workspace,
  explicit: string | undefined,
  create: boolean,
): string => {
  if (explicit !== undefined) {
    return explicit;
  }

  if (!create) {
    throw noManagedBoxes(workspace.kind);
  }

  return defaultBoxName(workspace.repo?.branch ?? null);
};

/**
 * Rejects a new box before any state is written when no image is installed or the image lacks the
 * launched agent. Reads only the image metadata; creation verifies the pack itself.
 */
const preflightImage = (home: string, agent: AgentAdapter | undefined): void => {
  const image = readImageStatus(home);
  if (image === undefined) {
    throw new ImageError('image-missing', 'No offline base template is installed.');
  }

  if (
    agent !== undefined &&
    !installedAgents(image.installs, [agent], image.guestArch).includes(agent.id)
  ) {
    throw new CliError('agent-not-in-image', `The base image does not contain ${agent.id}.`, {
      hint: `Add it with abx image build, listing ${agent.id} with any other agents you use.`,
    });
  }
};

/**
 * Returns the warning for a new box whose name reads like a command or agent, or undefined.
 */
export const reservedNameWarning = (
  name: string,
  reserved: ReadonlyArray<string>,
): string | undefined => {
  if (!reserved.includes(name)) {
    return undefined;
  }

  return (
    `Creating a box named ${name}, which is also a command or agent name. ` +
    `Use another name if you meant abx ${name}.`
  );
};

/**
 * Opens or creates the target box under the box lock, verifies guest files and auth setup, and
 * returns the smolvm invocation ready to run or hand off.
 */
const prepareLaunch = (ctx: BoxContext, name: string, launch: Launch): Invocation => {
  const { options, agent, interactive } = launch;
  const { box, vm } = openOrCreateBox(ctx, name, {
    allowedHosts: options.allowedHosts,
    mode: options.network,
    agents: options.agents,
    primary: agent,
    loginProfile: options.loginProfile,
    access: options.access,
    connectors: options.connectors,
  });
  verifyLaunchFiles(vm, agent);
  // Session notices such as a resumed conversation print on their own after the box is ready.
  endActivity(interactive ? `Attaching to ${name}` : `Running in ${name}`, { ifShown: true });

  const auth = resolveLaunchAuth(ctx, box, vm, agent);
  const [firstArg] = options.command;
  if (agent && firstArg && auth.accountCommands.includes(firstArg)) {
    auth.setup();
    const argv = [agent.id, ...auth.guestArgs, ...options.command];
    return prepareCommand(vm, argv, { root: false, env: auth.env, terminal: interactive });
  }

  const prepared = prepareAgentAdapter(agent, auth.hasMode, auth.env, auth.guestArgs);
  if (!interactive) {
    auth.setup();
    const argv = prepared ? prepared.launch(options.command) : options.command;
    return prepareCommand(vm, argv, { root: options.root, env: auth.env });
  }

  return prepareInteractive({
    home: ctx.home,
    box,
    vm,
    launch: { ...launch, agent: prepared },
    setup: auth.setup,
  });
};

/**
 * Resolves the guest environment, extra CLI arguments, account subcommands, and pre-launch auth
 * setup callback for the selected agent inside `box`.
 */
const resolveLaunchAuth = (ctx: BoxContext, box: Box, vm: Vm, agent: AgentAdapter | undefined) => {
  const entry = box.auth?.find((selection) => selection.agent === agent?.id);
  const mode = entry && selectedMode(entry, agent);
  const env = boxEnvironment(box, agent);
  const supported = mode === undefined || mode.kind === 'unsupported' ? undefined : mode;
  const guestArgs = supported?.guestArgs ?? [];
  const accountCommands =
    supported?.kind === 'native-login' ? (supported.accountCommands ?? []) : [];

  /**
   * Verifies credential bindings and runs any guest-side authentication preparation command before
   * handing off to the agent.
   */
  const setup = (): void => {
    if (supported !== undefined && bindsCredential(supported)) {
      verifiedBoxBindings(ctx, box);
    }

    const prepare = supported?.prepareGuest;
    const guest = { env: { ...env, HOME: GUEST_HOME }, cwd: GUEST_HOME };
    if (prepare !== undefined && vm.exec(prepare, guest).code !== 0) {
      throw new Error('Could not prepare the selected agent authentication inside the box.');
    }
  };
  return { hasMode: mode !== undefined, env, guestArgs, accountCommands, setup };
};

/**
 * Wraps an agent adapter with its resolved guest environment and auth-mode CLI prefix arguments
 * when an explicit auth mode is active.
 */
const prepareAgentAdapter = (
  agent: AgentAdapter | undefined,
  hasMode: boolean,
  env: Record<string, string> | undefined,
  guestArgs: ReadonlyArray<string>,
): AgentAdapter | undefined => {
  if (!agent || !hasMode) {
    return agent;
  }

  return {
    ...agent,
    environment: { ...env },
    launch: (args: ReadonlyArray<string>, conversation?: AgentConversation) =>
      agent.launch([...guestArgs, ...args], conversation),
  };
};

/**
 * Checks that `/work` exists and that the launched agent executable is installed in the guest image
 * before starting a session or command.
 */
function verifyLaunchFiles(vm: Vm, agent: AgentAdapter | undefined): void {
  if (vm.exec(['test', '-d', GUEST_WORK_DIR]).code !== 0) {
    throw new Error('The box is missing its /work directory.');
  }

  if (
    agent &&
    vm.exec(['test', '-x', agent.executable ?? `/usr/local/bin/${agent.id}`]).code !== 0
  ) {
    throw new Error(
      `Add ${agent.id} to the base image with abx image build. ` +
        'Existing boxes keep their original image.',
    );
  }
}

/**
 * The `[abx]` lines that replace dtach's exit messages, with the command that reattaches.
 */
const sessionFarewell = (box: Box, program: string, launch: Launch): SessionFarewell => {
  const { options, agent } = launch;
  const color = usesColor(STDERR);
  const verb = agent?.id ?? (options.root ? 'shell --root' : 'shell');
  const named = options.session === undefined ? '' : ` --session ${shellWord(options.session)}`;
  const what = options.session ?? program.replace('root-shell', 'root shell');
  const badge = paint(theme.badge, theme.accent, color) + '  ';
  const hint = paint(`Reattach with ${boxCommand(box, verb)}${named}`, '2', color);
  return {
    ended: badge + `Closed ${what} in ${box.name}.`,
    detached: badge + `Detached from ${what} in ${box.name}. It keeps running.  ` + hint,
  };
};

/**
 * Inputs required to prepare an interactive dtach terminal session inside a running box.
 */
type InteractiveLaunch = {
  /**
   * State home directory where updated session metadata is persisted.
   */
  home: string;

  /**
   * Verified box record whose session list is read and updated.
   */
  box: Box;

  /**
   * Running VM handle for the box.
   */
  vm: Vm;

  /**
   * Launch options and prepared agent adapter.
   */
  launch: Launch;

  /**
   * Pre-launch authentication verification and guest setup callback.
   */
  setup: () => void;
};

/**
 * Prepares an interactive terminal invocation, verifying session profile ownership and persisting
 * any newly created session record to `box.json`.
 */
const prepareInteractive = ({ home, box, vm, launch, setup }: InteractiveLaunch): Invocation => {
  const { options, agent } = launch;
  const program = agent?.id ?? (options.root ? 'root-shell' : 'shell');
  const session = options.session ?? program;
  const previous = box.sessions.find((entry) => entry.name === session);
  if (previous && previous.program !== program) {
    throw new Error('That session name is already used by another profile in this box.');
  }

  const prepared = prepareTerminal(vm, {
    command: options.command,
    root: options.root,
    session,
    previous,
    agent,
    farewell: sessionFarewell(box, program, launch),
    setup,
  });
  if (prepared.session) {
    const sessions = box.sessions.filter((entry) => entry.name !== session);
    writeBox(home, { ...box, sessions: [...sessions, prepared.session] });
  }

  return prepared.invocation;
};
