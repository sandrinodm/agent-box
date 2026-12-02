import type { MachineStatus, Smolvm } from '@agent-box/smolvm';

import { escapeOutput } from '@agent-box/smolvm';

import type { Box } from '../boxes/state.ts';
import type { WorkspaceRecord } from '../workspaces/registry.ts';
import type { Command, CommandContext } from './command.ts';
import type { BoxRow, BoxScope, Listing, SessionJson } from './ls-output.ts';

import { describeBoxAccess } from '../boxes/credentials/box-access.ts';
import { repoContext, resolveWorkspace } from '../boxes/host.ts';
import { inspectBox } from '../boxes/machine.ts';
import { listBoxes, noSuchBox } from '../boxes/state.ts';
import { formatError } from '../output/errors.ts';
import { beginActivity, endActivity, step } from '../output/progress.ts';
import { liveSessionSockets, sessionSocket } from '../sessions/terminal.ts';
import { listWorkspaces } from '../workspaces/registry.ts';
import { allBoxesFlag, parseBoxScope } from './box-selection.ts';
import { flag } from './flags.ts';
import { JSON_FLAG, printJson } from './json-output.ts';
import { jsonRow, printBoxes } from './ls-output.ts';

/**
 * Asks each running box which of its terminal sessions are live.
 */
const SESSIONS = '--sessions';

/**
 * Registered workspaces by id.
 */
type Registry = Map<string, WorkspaceRecord>;

/**
 * Lists saved boxes and host-state diagnostics in the requested repository scope.
 */
export const listCommand: Command = {
  /**
   * Primary command verb invoked as `abx ls`.
   */
  name: 'ls',

  /**
   * Alternate command verb accepted in place of `ls`.
   */
  aliases: ['list'],

  /**
   * One-line description rendered in command listings and `abx help ls`.
   */
  summary: 'List boxes and their current state.',

  /**
   * Invocation synopsis accepting an optional box filter or `--all`, plus `--sessions` and
   * `--json`.
   */
  usage: ['abx ls [box | --all] [--sessions] [--json]'],

  /**
   * Optional box name filter; when omitted, lists every box in the active workspace.
   */
  arguments: [
    {
      name: 'box',
      description: 'Show only the box with this name. Without one, every box of the workspace.',
      optional: true,
    },
  ],

  /**
   * Flags controlling cross-workspace listing, guest session liveness probes, and JSON output.
   */
  flags: [
    allBoxesFlag('List boxes across repositories and scratch directories, with their workspace.'),
    flag(
      SESSIONS,
      'Also list the terminal sessions of each box, asking each running box which are live.',
    ),
    JSON_FLAG,
  ],

  /**
   * Never requires an interactive TTY; emits tab-separated rows when stdout is not a terminal.
   */
  terminal: 'never',

  /**
   * Schema metadata for `abx ls --json`, including conditional `sessions` entries.
   */
  json: {
    description:
      'Every box in scope. "workspace" is the folder the workspace registry records, and null when neither the registry nor the box records one. ' +
      '"kind" is null for a machine whose workspace is not registered. "state", "network" and "machine" are null unless status is "ready". ' +
      '"connectors" lists the agents whose account connectors the box turned on, empty unless status is "ready". ' +
      '"message" explains an "error" or "missing-state" row. "sessions" is present only with --sessions: the sessions the box recorded, or null unless the box is ready and running. ' +
      '"running" is whether the session is live in the guest, or null when the guest could not be asked. "conversationState" is updated on the next launch of the session.',
    shape: {
      boxes: [
        {
          name: 'string',
          workspace: 'string | null',
          workspaceId: 'string',
          kind: 'git | scratch | null',
          status: 'ready | incomplete | error | missing-state',
          state: 'string | null',
          network: { mode: 'off | restricted', hosts: ['string'] },
          machine: 'string | null',
          access: ['string'],
          connectors: ['string'],
          message: 'string | null',
          sessions: [
            {
              name: 'string',
              program: 'string',
              conversation: 'string',
              conversationState: 'pending | confirmed',
              running: 'boolean | null',
            },
          ],
        },
      ],
    },
  },

  /**
   * Usage notes covering default workspace scope, stable TSV columns, and guest command execution.
   */
  notes: [
    'Defaults to the current Git checkout or scratch directory. A box name filters the list.',
    'Without --json and without a terminal, prints one tab-separated row per box: name, state, network, machine and access entries, with the workspace after the name for --all. The columns stay as they are; new fields appear only in --json.',
    'Plain ls runs nothing inside the boxes. --sessions runs one command in each running box.',
  ],

  /**
   * Example invocations shown at the bottom of `abx help ls`.
   */
  examples: ['abx ls --all', 'abx ls --json', 'abx ls --sessions --json'],

  /**
   * Parses scope and output flags, inspects boxes in read-only mode, and writes JSON, a terminal
   * table, or tab-separated records. Always returns 0 on success.
   */
  run: (args, context) => {
    const { name, all } = parseBoxScope('ls', args, context.scratch);
    const sessions = args.has(SESSIONS);
    beginActivity('List');
    step('Read box status', { transient: true });
    const listing = all
      ? listAll(context.openHost, sessions)
      : listWorkspace(context, name, sessions);
    endActivity(undefined, { ifShown: true });
    if (args.has(JSON_FLAG.name)) {
      const boxes = listing.rows.map((row) =>
        sessions
          ? { ...jsonRow(row), sessions: row.kind === 'ready' ? (row.sessions ?? null) : null }
          : jsonRow(row),
      );
      printJson({ boxes });
    } else {
      printBoxes(listing, { all, forcedScratch: context.scratch === true });
    }

    return 0;
  },
};

/**
 * Lists every saved box and stray labeled machine across all workspaces without creating home
 * state.
 */
function listAll(openHost: CommandContext['openHost'], sessions: boolean): Listing {
  const host = openHost({ create: false });
  return {
    rows: boxRows(host.backend, listBoxes(host.home), {
      scope: undefined,
      registry: readRegistry(host.home),
      sessions,
    }),
    scope: undefined,
  };
}

/**
 * Lists boxes belonging to the current workspace, optionally filtered to one name. Throws
 * `noSuchBox` when a named box is not found.
 */
function listWorkspace(
  context: CommandContext,
  name: string | undefined,
  sessions: boolean,
): Listing {
  const host = context.openHost({ create: false });
  const workspace = resolveWorkspace({ scratch: context.scratch });
  const ctx = repoContext(host, { create: false, workspace });
  if (!ctx) {
    if (name !== undefined) {
      throw noSuchBox(workspace.kind);
    }

    return { rows: [], scope: { workspaceId: '', name, scratch: workspace.kind === 'scratch' } };
  }

  const boxes = listBoxes(host.home, ctx.workspaceId);
  const selected = name ? boxes.filter((box) => box.name === name) : boxes;
  const scope = { workspaceId: ctx.workspaceId, name, scratch: ctx.kind === 'scratch' };
  const rows = boxRows(host.backend, selected, {
    scope,
    registry: readRegistry(host.home),
    sessions,
  });
  if (name !== undefined && rows.length === 0) {
    throw noSuchBox(ctx.kind);
  }

  return { rows, scope };
}

/**
 * Combines inspected host-state boxes with any labeled backend machines missing host state in
 * scope.
 */
function boxRows(
  backend: Smolvm,
  boxes: Array<Box>,
  options: { scope: BoxScope | undefined; registry: Registry; sessions: boolean },
): Array<BoxRow> {
  const { scope, registry, sessions } = options;
  const knownMachines = new Set(boxes.map((box) => box.id));
  const rows = boxes.map((box) => readBoxRow(backend, box, { registry, sessions }));
  for (const status of backend.list()) {
    const id = status.labels['agent-box.id'];
    const workspaceId = status.labels['agent-box.workspace'];
    const name = status.labels['agent-box.box'];
    const matchesScope =
      scope === undefined ||
      (scope.workspaceId === workspaceId && (scope.name === undefined || scope.name === name));
    if (id && workspaceId && name && !knownMachines.has(id) && matchesScope) {
      rows.push({
        kind: 'diagnostic',
        status: 'missing-state',
        name: escapeOutput(name),
        workspaceId: escapeOutput(workspaceId),
        workspaceKind: registry.get(workspaceId)?.kind,
        workspacePath: registry.get(workspaceId)?.path,
        message: `missing host state (${escapeOutput(status.name)})`,
      });
    }
  }

  return rows;
}

/**
 * Inspects one saved box against the backend, turning inspection failures into `error` rows instead
 * of aborting the listing.
 */
const readBoxRow = (
  backend: Smolvm,
  saved: Box,
  options: { registry: Registry; sessions: boolean },
): BoxRow => {
  const workspace = options.registry.get(saved.workspaceId);
  const base = {
    name: saved.name,
    workspaceId: saved.workspaceId,
    workspaceKind: workspace?.kind,
    workspacePath: workspace?.path ?? saved.workspacePath,
  };
  try {
    const { box, status } = inspectBox(backend, saved);
    if (!box.ready) {
      return { kind: 'incomplete', ...base };
    }

    return {
      kind: 'ready',
      ...base,
      state: escapeOutput(status.reportedState),
      network: box.network,
      machine: status.name,
      access: describeBoxAccess(box),
      connectors: box.connectors ?? [],
      sessions: options.sessions ? readSessions(backend, box, status) : undefined,
    };
  } catch (error) {
    return { kind: 'diagnostic', status: 'error', ...base, message: formatError(error) };
  }
};

/**
 * Lists a box's recorded sessions and, for a running box, which are live in the guest, with one
 * guest command. Returns null for a box that is not running.
 */
const readSessions = (
  backend: Smolvm,
  box: Box,
  status: MachineStatus,
): Array<SessionJson> | null => {
  if (status.state !== 'running') {
    return null;
  }

  let live: Set<string> | undefined;
  try {
    live = liveSessionSockets(backend.machine(status.name));
  } catch {
    live = undefined;
  }

  return box.sessions.map((session) => ({
    name: session.name,
    program: session.program,
    conversation: session.conversation,
    conversationState: session.conversationState,
    running:
      live === undefined
        ? null
        : live.has(sessionSocket({ name: session.name, program: session.program })),
  }));
};

/**
 * Reads the workspace registry by id, skipping damaged entries.
 */
const readRegistry = (home: string): Registry =>
  new Map(
    listWorkspaces(home).flatMap((entry) =>
      'record' in entry ? [[entry.record.id, entry.record] as const] : [],
    ),
  );
