import type { AuthChoice } from './auth-choices.ts';
import type { ActionName } from './catalog.ts';
import type {
  Action,
  Item,
  Menu,
  MenuName,
  WizardBox,
  WizardMode,
  WizardReadiness,
  WizardState,
  WorkspaceChoice,
} from './types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { shellWord } from '../../boxes/command-hint.ts';
import { DIRECTORY_FLAG, NO_GIT_FLAG } from '../command.ts';
import { authChoices } from './auth-choices.ts';
import {
  ACTIONS,
  AGENT_LABELS,
  BADGES,
  GIT_ONLY,
  IMAGE_BUILD,
  LANDING_MODES,
  NEEDS_BOX,
  SCRATCH_DESCRIPTIONS,
  STARTS_BOX,
  WORKSPACE_ITEMS,
} from './catalog.ts';

/**
 * The machine state listed first in the box picker.
 */
const RUNNING = 'running';

/**
 * The status of an auth route that needs no badge.
 */
const VERIFIED = 'verified';

/**
 * The image menu rows: one per agent, then all of them.
 */
const IMAGE_ITEMS = [
  ...AGENT_NAMES.map((name) => ({
    label: AGENT_LABELS[name],
    detail: IMAGE_BUILD + ' ' + name,
    value: name,
  })),
  { label: 'All available agents', detail: IMAGE_BUILD },
];

/**
 * The actions in menu order. Without an image, building one comes first and the actions that start
 * a box say they need it. With an image but no signed-in agent, setting up authentication comes
 * second.
 */
export function workspaceActions(
  workspace: WorkspaceChoice,
  readiness: WizardReadiness | undefined,
  boxes: ReadonlyArray<WizardBox> | undefined,
): ReadonlyArray<Action> {
  const scratch = workspace.mode !== 'git';
  const available = ACTIONS.filter(({ name }) => !scratch || !GIT_ONLY.includes(name));
  const missingImage = readiness !== undefined && readiness.image === undefined;
  const signedOut = readiness?.image !== undefined && readiness.ready.length === 0;
  const noBoxes = boxes?.length === 0;
  const auth = signedOut ? 'auth' : undefined;
  const ordered = promote(available, missingImage ? 'image' : auth);
  return ordered.map(({ name, label, detail, description }): Action => {
    const badges = [
      missingImage ? imageBadge(name) : undefined,
      noBoxes && NEEDS_BOX.includes(name) ? BADGES.noBoxes : undefined,
      signedOut && name === 'auth' ? BADGES.recommended : undefined,
    ];
    return {
      name,
      label,
      detail: usesWorkspace(name) ? commandText(workspaceArgs(workspace, name, [name])) : detail,
      description: scratch ? (SCRATCH_DESCRIPTIONS[name] ?? description) : description,
      badge: badges.find((badge) => badge !== undefined),
    };
  });
}

/**
 * Moves the image build to the top, or authentication to second place.
 */
function promote<T extends { name: ActionName }>(
  actions: ReadonlyArray<T>,
  name: ActionName | undefined,
): ReadonlyArray<T> {
  const promoted = actions.find((action) => action.name === name);
  if (promoted === undefined) {
    return actions;
  }

  const rest = actions.filter((action) => action !== promoted);
  const position = name === 'image' ? 0 : 1;
  return [...rest.slice(0, position), promoted, ...rest.slice(position)];
}

/**
 * The badge of an action while no image is installed.
 */
function imageBadge(action: ActionName): string | undefined {
  if (action === 'image') {
    return BADGES.required;
  }

  return STARTS_BOX.includes(action) ? BADGES.needsImage : undefined;
}

/**
 * Running boxes first, then by name.
 */
export function sortBoxes(boxes: ReadonlyArray<WizardBox>): Array<WizardBox> {
  return boxes.toSorted((left, right) => {
    const running = Number(right.state === RUNNING) - Number(left.state === RUNNING);
    return running || left.name.localeCompare(right.name);
  });
}

/**
 * Whether an action's command works on the current workspace and so repeats -C and --no-git.
 */
export function usesWorkspace(action: ActionName): boolean {
  return action !== 'image' && action !== 'auth';
}

/**
 * Prefixes the workspace options an action's command needs.
 */
export function workspaceArgs(
  workspace: WorkspaceChoice,
  action: ActionName,
  args: ReadonlyArray<string>,
): Array<string> {
  if (!usesWorkspace(action)) {
    return [...args];
  }

  const directory = workspace.directory === undefined ? [] : [DIRECTORY_FLAG, workspace.directory];
  const scratch = workspace.mode === 'forced-scratch' ? [NO_GIT_FLAG] : [];
  return [...directory, ...scratch, ...args];
}

/**
 * The shell text of an abx command.
 */
export function commandText(args: ReadonlyArray<string>): string {
  return ['abx', ...args.map(shellWord)].join(' ');
}

/**
 * Builds a menu page with the scratch header.
 */
export function menu(
  name: MenuName,
  trail: ReadonlyArray<string>,
  page: Pick<Menu, 'title' | 'description' | 'items'> & Partial<Pick<Menu, 'selected' | 'subject'>>,
): Menu {
  return { kind: 'menu', name, trail, selected: 0, ...page };
}

/**
 * The menu of agents, for a launch or for setting up authentication.
 */
export function agentMenu(state: WizardState, trail: ReadonlyArray<string>): Menu {
  const auth = state.flow === 'auth';
  const items = AGENT_NAMES.map((agent): Item => ({
    label: AGENT_LABELS[agent],
    detail: auth
      ? commandText(['auth', 'set', agent])
      : commandText(workspaceArgs(state, 'run', [agent])),
    value: agent,
    badge: agentBadge(state.readiness, agent, auth),
  }));
  const launch =
    state.mode === 'git'
      ? 'The agent runs inside the selected box and works on its own Git branch.'
      : 'The agent uses /work inside the selected scratch box.';
  return menu('agents', trail, {
    title: auth ? 'Choose an agent to sign in' : 'Choose an agent',
    description: auth ? 'Each agent keeps its own sign-in.' : launch,
    selected: state.selected.agents,
    items,
  });
}

/**
 * Why an agent is not ready, if readiness says so. Setting up authentication marks only missing
 * sign-ins.
 */
function agentBadge(
  readiness: WizardReadiness | undefined,
  agent: string,
  auth: boolean,
): string | undefined {
  if (readiness?.image === undefined) {
    return undefined;
  }

  if (!readiness.image.includes(agent)) {
    return auth ? undefined : BADGES.notInImage;
  }

  return readiness.ready.includes(agent) ? undefined : BADGES.noSignIn;
}

/**
 * The menu of agents to build an image with.
 */
export function imageMenu(state: WizardState, trail: ReadonlyArray<string>): Menu {
  return menu('images', trail, {
    title: 'Choose an agent to build',
    description:
      'Install one agent in the guest image, or include all available agents. ' +
      'Existing boxes keep their image.',
    items: IMAGE_ITEMS,
    selected: state.selected.images,
  });
}

/**
 * The workspace of this folder, or every workspace.
 */
export function workspaceMenu(trail: ReadonlyArray<string>): Menu {
  return menu('workspace', trail, {
    title: 'Choose a workspace view',
    description: 'A workspace holds the boxes of one checkout or scratch directory.',
    items: WORKSPACE_ITEMS,
  });
}

/**
 * The sign-in methods of an agent, labelled with their status unless verified.
 */
export function authMenu(state: WizardState, agent: string, trail: ReadonlyArray<string>): Menu {
  const items = agentChoices(state, agent).map((choice, index): Item => ({
    label: choice.label,
    detail: commandText(choice.args),
    value: String(index),
    badge: choice.status === VERIFIED ? undefined : choice.status,
  }));
  return menu('auth', trail, {
    title: 'Choose a sign-in method',
    description: 'Methods are listed by provider, sign-in mode, and credential access.',
    items,
    subject: agent,
  });
}

/**
 * The sign-in choices of an agent, with statuses from readiness.
 */
export function agentChoices(state: WizardState, agent: string): Array<AuthChoice> {
  return authChoices(agent, state.readiness?.auth?.[agent]);
}

/**
 * The landing modes for a box.
 */
export function landingMenu(state: WizardState, box: string, trail: ReadonlyArray<string>): Menu {
  const items = LANDING_MODES.map(({ label, value }) => ({
    label,
    detail: commandText(workspaceArgs(state, 'land', landingArgs('land', box, value))),
    value,
  }));
  return menu('landing', trail, {
    title: 'Choose how to land',
    description: 'Review the box with the same mode before landing it.',
    items,
    subject: box,
  });
}

/**
 * The diff or land arguments for a box and landing flag. A blank box leaves the choice to abx.
 */
export function landingArgs(verb: 'diff' | 'land', box: string, flag: string): Array<string> {
  return [verb, box, flag].filter(Boolean);
}

/**
 * What a blank or new name means for a verb.
 */
export function boxNameGuide(mode: WizardMode, verb: string, required: boolean): string {
  if (required) {
    return mode === 'git'
      ? 'The new box starts from your current Git commit on its own branch.'
      : 'The new scratch box belongs to this directory.';
  }

  if (NEEDS_BOX.some((action) => action === verb)) {
    return 'Leave blank to use the only box.';
  }

  if (mode === 'git') {
    return (
      'Leave blank to use the only box, or create one from committed Git history ' +
      'if none exist.'
    );
  }

  return 'Leave blank to use the only scratch box for this directory or create one if none exist.';
}
