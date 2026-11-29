import type { AgentAuthMode } from '@agent-box/agent-api';

import { availableAuthAccess, requireAgent } from '../../agents.ts';

/**
 * The mode `abx auth set` selects without `--mode`.
 */
const DEFAULT_MODE = 'api-key';

/**
 * The access route `abx auth status` reports as experimental.
 */
const EXPERIMENTAL_ACCESS = 'global';

/**
 * An authentication mode a box can use.
 */
type UsableMode = Exclude<AgentAuthMode, { kind: 'unsupported' }>;

/**
 * One route's entry in `abx auth status --json`, as far as the wizard reads it.
 */
export type AuthRouteStatus = {
  /**
   * The upstream provider.
   */
  provider: string;

  /**
   * The login method.
   */
  mode: string;

  /**
   * The access route, or null for an unsupported mode.
   */
  access: string | null;

  /**
   * "verified", "unverified", "experimental" or "unsupported".
   */
  status: string;
};

/**
 * One way an agent can sign in: a mode with one access route, and the command that selects it.
 */
export type AuthChoice = {
  /**
   * The provider, mode and access route, for a menu row.
   */
  label: string;

  /**
   * The status `abx auth status` reports for the route.
   */
  status: string;

  /**
   * How the agent signs in, which decides what the command asks for.
   */
  kind: UsableMode['kind'];

  /**
   * The abx arguments that save the choice, with only the options needed to select it.
   */
  args: Array<string>;
};

/**
 * Every supported mode and access route of an agent, in the order its adapter lists them, with
 * statuses from `abx auth status --json` when known. Host-managed logins are selected with `abx
 * auth login`; every other mode with `abx auth set`.
 */
export const authChoices = (
  agent: string,
  statuses: ReadonlyArray<AuthRouteStatus> = [],
): Array<AuthChoice> => {
  const modes = requireAgent(agent).authModes.filter(
    (mode): mode is UsableMode => mode.kind !== 'unsupported',
  );
  return modes.flatMap((mode) =>
    availableAuthAccess(mode).map((access) => ({
      label: `${mode.provider} / ${mode.mode} · ${access}`,
      status: routeStatus(statuses, mode, access),
      kind: mode.kind,
      args: choiceArgs(agent, modes, mode, access),
    })),
  );
};

/**
 * The reported status of a route, or what status reports without verification evidence.
 */
const routeStatus = (
  statuses: ReadonlyArray<AuthRouteStatus>,
  mode: UsableMode,
  access: string,
): string => {
  const reported = statuses.find(
    (entry) =>
      entry.provider === mode.provider && entry.mode === mode.mode && entry.access === access,
  );
  if (reported !== undefined) {
    return reported.status;
  }

  return access === EXPERIMENTAL_ACCESS ? 'experimental' : 'unverified';
};

/**
 * The command for one route. `--provider` is added when another provider offers the same mode,
 * `--mode` unless it is the default, and `--access` when the mode or a same-named mode of the
 * provider offers more than one route.
 */
const choiceArgs = (
  agent: string,
  modes: ReadonlyArray<UsableMode>,
  mode: UsableMode,
  access: string,
): Array<string> => {
  const login = mode.kind === 'host-login';
  const peers = modes.filter(
    (candidate) =>
      candidate !== mode &&
      candidate.mode === mode.mode &&
      (!login || candidate.kind === 'host-login'),
  );
  const provider = peers.some((candidate) => candidate.provider !== mode.provider);
  const sameProvider = peers.some((candidate) => candidate.provider === mode.provider);
  const routes = availableAuthAccess(mode).length > 1 || sameProvider;
  return [
    'auth',
    login ? 'login' : 'set',
    agent,
    ...(provider ? ['--provider', mode.provider] : []),
    ...(login || mode.mode !== DEFAULT_MODE ? ['--mode', mode.mode] : []),
    ...(routes && !login ? ['--access', access] : []),
  ];
};
