import type { AgentAdapter, AgentConversation } from '@agent-box/agent-api';
import type { Invocation, Vm } from '@agent-box/smolvm';

import { GUEST_HOME } from '@agent-box/agent-api';
import { guestCommand, sessionSaveCursorCommand, sessionWrapCommand } from '@agent-box/guest';
import { escapeOutput } from '@agent-box/smolvm';
import { randomUUID } from 'node:crypto';

import type { Session } from './session.types.ts';

import { GUEST_AGENT_USER, GUEST_ROOT_HOME, GUEST_ROOT_USER, GUEST_WORK_DIR } from '../guest.ts';
import { notice } from '../output/terminal.ts';
import { ensureTerminfo, terminalEnvironment } from './terminfo.ts';

/**
 * Directory prefix containing every abx terminal socket path in `/proc/net/unix`.
 */
const SOCKET_PREFIX = '/run/agent-box/';

/**
 * Private guest socket directory owned by the non-root `agent` user (`0700`).
 */
const SOCKET_OWNER_AGENT = '/run/agent-box/agent';

/**
 * Private guest socket directory owned by `root` (`0700`) for root shell sessions.
 */
const SOCKET_OWNER_ROOT = '/run/agent-box/root';

/**
 * Leading `dtach` arguments that create a named socket or attach if it already exists.
 */
const SESSION_COMMAND = ['dtach', '-A'];

/**
 * Shared `dtach` flags: disable suspend (`-z`), redraw on `SIGWINCH`, and detach with `Ctrl-\`.
 */
const SESSION_FLAGS = ['-z', '-r', 'winch', '-e', '^\\'];

/**
 * Login shell executed inside `dtach` when no agent adapter is selected.
 */
const DEFAULT_SHELL = ['/bin/bash', '-l'];

/**
 * Exit code from `conversationProbe` indicating no transcript file exists for the ID.
 */
const TRANSCRIPT_ABSENT = 1;

/**
 * Exit code from `conversationProbe` indicating a transcript exists but contains no saved dialogue.
 */
const TRANSCRIPT_UNUSED = 3;

/**
 * The lines shown in place of dtach's own exit messages: one when the session ends, one when the
 * user detaches and leaves it running.
 */
export type SessionFarewell = {
  /**
   * Line printed by the session wrapper when the `dtach` socket disappears after exit.
   */
  readonly ended: string;

  /**
   * Line printed by the session wrapper when the user detaches while the socket stays live.
   */
  readonly detached: string;
};

/**
 * Inputs for preparing an interactive `dtach` terminal handoff into a running box.
 */
type TerminalOptions = {
  /**
   * Extra CLI arguments forwarded to the agent launcher; ignored for plain shells.
   */
  command: Array<string>;

  /**
   * Session name used for the `<session>.sock` filename and user-facing notices.
   */
  session: string;

  /**
   * Runs the session and owns its socket as `root` instead of the `agent` user.
   */
  root: boolean;

  /**
   * Agent adapter to launch, or `undefined` to start `DEFAULT_SHELL`.
   */
  agent: AgentAdapter | undefined;

  /**
   * Previously recorded session state used to detect `TERM` mismatches or resume a conversation.
   */
  previous: Session | undefined;

  /**
   * Replacement lines printed when the wrapped `dtach` process exits or detaches.
   */
  farewell: SessionFarewell;

  /**
   * Optional host callback invoked only before launching a fresh session, skipped on reattach.
   */
  setup?: () => void;
};

/**
 * How a one-shot guest command runs.
 */
export type CommandOptions = {
  /**
   * Runs as root in place of the agent user.
   */
  root: boolean;

  /**
   * Extra guest environment. HOME and SHELL are always set for the selected user.
   */
  env?: Record<string, string> | undefined;

  /**
   * Allocates a pseudo-terminal and prepares terminfo for the host TERM. Defaults to false.
   */
  terminal?: boolean;
};

/**
 * Result of preparing an interactive terminal handoff.
 */
type PreparedTerminal = {
  /**
   * Host command invocation that attaches to or starts the wrapped guest `dtach` session.
   */
  invocation: Invocation;

  /**
   * New or updated session metadata to persist, or `undefined` when reattaching to a live socket.
   */
  session?: Session;
};

/**
 * Builds a one-shot invocation that preserves stdin and the guest exit status.
 */
export const prepareCommand = (
  vm: Vm,
  command: Array<string>,
  options: CommandOptions,
): Invocation => {
  const { root, env = {}, terminal = false } = options;
  const guest = guestOptions(
    root,
    terminal ? { ...env, ...terminalEnvironment(ensureTerminfo(vm)) } : env,
  );
  return vm.invocation(command, guest, terminal);
};

/**
 * Prepares terminfo and a named dtach process or exact conversation before terminal handoff.
 */
export const prepareTerminal = (vm: Vm, options: TerminalOptions): PreparedTerminal => {
  const { command, agent, session, previous, root } = options;
  const owner = root ? SOCKET_OWNER_ROOT : SOCKET_OWNER_AGENT;
  prepareSocketDirectory(vm, owner, root);
  const socket = `${owner}/${session}.sock`;
  const term = ensureTerminfo(vm);
  const guest = guestOptions(root, { ...agent?.environment, ...terminalEnvironment(term) });
  const attach = { socket, guest, session, previous, farewell: options.farewell };
  if (socketIsLive(vm, socket)) {
    return { invocation: reattach(vm, attach) };
  }

  const probe = agent?.conversationProbe;
  const observed =
    previous && probe ? vm.exec(probe(previous.conversation), guestOptions(false, {})) : undefined;
  if (observed !== undefined && socketIsLive(vm, socket)) {
    return { invocation: reattach(vm, attach) };
  }

  options.setup?.();
  const conversation = selectConversation(agent, previous, observed?.code);
  const launchCommand = sessionCommand(agent, command, conversation);
  const state = buildSessionState(options, term, conversation);
  const saved = sessionSaveCursorCommand(`${socket}.ended`, launchCommand);
  const dtach = [...SESSION_COMMAND, socket, ...SESSION_FLAGS, ...saved];
  const invocation = vm.invocation(withFarewell(dtach, socket, options.farewell), guest, true);
  return { invocation, session: state };
};

/**
 * Builds the host-persisted session record for a newly launched or resumed conversation.
 */
const buildSessionState = (
  options: Pick<TerminalOptions, 'session' | 'agent' | 'root'>,
  term: string,
  conversation: AgentConversation | undefined,
): Session => {
  return {
    name: options.session,
    program: options.agent?.id ?? shellProfile(options.root),
    term,
    conversation: conversation?.id ?? randomUUID(),
    conversationState: conversation?.kind === 'resume' ? 'confirmed' : 'pending',
  };
};

/**
 * Parameters needed to reattach an interactive terminal to an existing guest `dtach` socket.
 */
type Attach = {
  /**
   * Absolute path to the live guest `dtach` Unix socket.
   */
  socket: string;

  /**
   * Guest execution options (`cwd`, `user`, and resolved terminal environment) for the attach call.
   */
  guest: ReturnType<typeof guestOptions>;

  /**
   * Session name displayed in the reattach notice.
   */
  session: string;

  /**
   * Prior session metadata used to warn when the original `TERM` differs from the current one.
   */
  previous: Session | undefined;

  /**
   * Replacement lines printed when the reattached `dtach` process exits or detaches.
   */
  farewell: SessionFarewell;
};

/**
 * Logs a reattach notice and returns the wrapped `dtach -a` invocation for a live socket.
 */
const reattach = (vm: Vm, attach: Attach): Invocation => {
  const { socket, guest, session, previous, farewell } = attach;
  const term = guest.env.TERM;
  const description =
    previous && previous.term !== term
      ? `${session} with TERM=${escapeOutput(previous.term)}`
      : session;
  notice(`Reattaching to process ${description}.`);
  const dtach = ['dtach', '-a', socket, ...SESSION_FLAGS];
  return vm.invocation(withFarewell(dtach, socket, farewell), guest, true);
};

/**
 * Wraps a `dtach` argv vector with `/usr/local/libexec/abx-session` to replace dtach exit banners.
 */
const withFarewell = (
  dtach: Array<string>,
  socket: string,
  farewell: SessionFarewell,
): Array<string> => {
  return sessionWrapCommand(socket, farewell.ended, farewell.detached, dtach);
};

/**
 * Guest process options passed to `Vm.exec` and `Vm.invocation`.
 */
type GuestOptions = {
  /**
   * Guest working directory inside the box.
   */
  cwd: string;

  /**
   * Guest Linux account running the command (`root` or `agent`).
   */
  user: string;

  /**
   * Guest environment variables, always including `HOME` and `SHELL`.
   */
  env: Record<string, string>;
};

/**
 * Constructs guest execution options with the workspace `cwd`, target user, `HOME`, and `SHELL`.
 */
const guestOptions = (root: boolean, env: Record<string, string>): GuestOptions => {
  const home = root ? GUEST_ROOT_HOME : GUEST_HOME;
  const user = root ? GUEST_ROOT_USER : GUEST_AGENT_USER;
  return { cwd: GUEST_WORK_DIR, user, env: { ...env, HOME: home, SHELL: '/bin/bash' } };
};

/**
 * Ensures `/run/agent-box` (`0755`) and the owner-specific socket directory (`0700`) exist in the
 * guest. Throws if either `install -d` command exits non-zero.
 */
const prepareSocketDirectory = (vm: Vm, owner: string, root: boolean): void => {
  const account = root ? 'root' : 'agent';
  const base = vm.exec(['install', '-d', '-m', '0755', '/run/agent-box'], {
    user: GUEST_ROOT_USER,
  });
  if (base.code !== 0) {
    throw new Error('Could not prepare the guest terminal socket directory.');
  }

  const result = vm.exec(['install', '-d', '-m', '0700', '-o', account, '-g', account, owner], {
    user: GUEST_ROOT_USER,
  });
  if (result.code !== 0) {
    throw new Error('Could not prepare the guest terminal socket owner.');
  }
};

/**
 * Checks `/proc/net/unix` in the guest for a listening socket at `socket`. Throws if the guest
 * probe fails with an exit code other than 0 (live) or 1 (absent).
 */
const socketIsLive = (vm: Vm, socket: string): boolean => {
  const result = vm.exec(
    guestCommand('live-sockets', { prefix: SOCKET_PREFIX, exactPath: socket }, { timeout: '5s' }),
    { user: GUEST_ROOT_USER },
  );
  if (result.code !== 0 && result.code !== 1) {
    throw new Error('Could not check the guest terminal socket.');
  }

  return result.code === 0;
};

/**
 * Lists the listening terminal sockets of a running box with one guest command, using the same
 * `/proc/net/unix` check as a launch.
 */
export const liveSessionSockets = (vm: Vm): Set<string> => {
  const result = vm.exec(
    guestCommand('live-sockets', { prefix: SOCKET_PREFIX }, { timeout: '5s' }),
    { user: GUEST_ROOT_USER },
  );
  if (result.code !== 0) {
    throw new Error('Could not list the guest terminal sockets.');
  }

  return new Set(result.stdout.split('\n').filter((line) => line !== ''));
};

/**
 * The guest socket of a recorded session: root shells keep theirs under the root owner directory.
 */
export const sessionSocket = (session: Pick<Session, 'name' | 'program'>): string => {
  const owner = session.program === shellProfile(true) ? SOCKET_OWNER_ROOT : SOCKET_OWNER_AGENT;
  return `${owner}/${session.name}.sock`;
};

/**
 * Builds the inner command for `dtach` and emits a notice indicating resume vs fresh start.
 */
const sessionCommand = (
  agent: AgentAdapter | undefined,
  command: Array<string>,
  conversation: AgentConversation | undefined,
): Array<string> => {
  const launchCommand = agent ? agent.launch(command, conversation) : DEFAULT_SHELL;
  if (conversation?.kind === 'resume') {
    notice(`Resuming conversation ${conversation.id}.`);
  } else {
    notice('Starting a fresh terminal session.');
  }

  return launchCommand;
};

/**
 * Chooses whether to start a fresh conversation, reuse a pending ID, or resume a confirmed one.
 * Returns `undefined` for agents without a `conversationProbe`; throws on unexpected probe exit
 * codes.
 */
const selectConversation = (
  agent: AgentAdapter | undefined,
  previous: Session | undefined,
  probeStatus: number | undefined,
): AgentConversation | undefined => {
  if (agent?.conversationProbe === undefined) {
    return undefined;
  }

  if (previous === undefined) {
    return { id: randomUUID(), kind: 'fresh' };
  }

  if (probeStatus === 0) {
    return { id: previous.conversation, kind: 'resume' };
  }

  if (probeStatus !== TRANSCRIPT_ABSENT && probeStatus !== TRANSCRIPT_UNUSED) {
    throw new Error('Could not confirm the saved conversation in the box.');
  }

  // Preparations share an ID until dtach owns the socket or Claude creates a transcript.
  const reuse = probeStatus === TRANSCRIPT_ABSENT && previous.conversationState === 'pending';
  const id = reuse ? previous.conversation : randomUUID();
  return { id, kind: 'fresh' };
};

/**
 * Returns the recorded session `program` identifier for a non-agent shell (`root-shell` or
 * `shell`).
 */
const shellProfile = (root: boolean): string => {
  return root ? 'root-shell' : 'shell';
};
