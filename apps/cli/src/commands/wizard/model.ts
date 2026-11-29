import type { ActionName } from './catalog.ts';
import type {
  Action,
  Input,
  Item,
  Menu,
  MenuName,
  Preview,
  SavedMenu,
  Update,
  Wizard,
  WizardOptions,
  WizardOutcome,
  WizardState,
} from './types.ts';

import { AGENT_NAMES } from '../../agents.ts';
import { validateBoxName } from '../../boxes/names.ts';
import { AUTH_PROMPTS, BADGES, SCRATCH_HEADER } from './catalog.ts';
import { editName, ENTER_KEYS, ESCAPE, EXIT_KEYS, nextSelection, QUIT_KEYS } from './keys.ts';
import { confirm, goBack, open, openName, preview } from './navigation.ts';
import {
  agentChoices,
  agentMenu,
  authMenu,
  commandText,
  imageMenu,
  landingArgs,
  landingMenu,
  menu,
  sortBoxes,
  usesWorkspace,
  workspaceActions,
  workspaceArgs,
  workspaceMenu,
} from './pages.ts';
import { KEY_LEFT, KEY_RESIZE, KEY_RIGHT } from './tty.ts';

/**
 * The picker row that asks for a new box name.
 */
const NEW_BOX = 'New box…';

/**
 * Starts a wizard with no host access. Readiness and boxes are read by the caller. Unrecognized
 * keys leave the current page unchanged.
 */
export function createWizard(options: WizardOptions): Wizard {
  const { mode, directory, readiness, boxes } = options;
  const actions = workspaceActions({ mode, directory }, readiness, boxes);
  const selected = { actions: 0, agents: 0, images: 0 };
  const header = mode === 'git' ? undefined : SCRATCH_HEADER;
  const state: WizardState = {
    mode,
    directory,
    readiness,
    boxes: boxes === undefined ? undefined : sortBoxes(boxes),
    header,
    actions,
    flow: undefined,
    selected,
    pickers: new Map(),
    drafts: new Map(),
    history: [],
    current: {
      kind: 'menu',
      title: 'Choose an action',
      name: 'actions',
      trail: [],
      items: actions,
      selected: selected.actions,
      description: actions[selected.actions]?.description,
      header,
    },
  };
  return {
    view: () => state.current,
    needsCheckout: () => state.mode === 'git' && usesWorkspace(pageAction(state)),
    handleKey: (key) => handleKey(state, key),
    selectOption: (index) => selectOption(state, index),
  };
}

/**
 * The action selected on the first page.
 */
function currentAction(state: WizardState): Action {
  const action = state.actions[state.selected.actions];
  if (action === undefined) {
    throw new Error('Wizard action selection is out of range.');
  }

  return action;
}

/**
 * The action whose command the current page leads to.
 */
function pageAction(state: WizardState): ActionName {
  const { current } = state;
  if (current.kind === 'preview' && current.action !== undefined) {
    return current.action;
  }

  if (current.kind === 'menu' && current.name === 'actions') {
    return currentAction(state).name;
  }

  return state.flow ?? currentAction(state).name;
}

/**
 * Applies one key to the current page.
 */
function handleKey(state: WizardState, key: number): Update | WizardOutcome {
  const { current } = state;
  if (EXIT_KEYS.has(key) || (current.kind !== 'input' && QUIT_KEYS.has(key))) {
    return 'cancel';
  }

  if (key === KEY_RESIZE) {
    return 'redraw';
  }

  if (key === ESCAPE || (key === KEY_LEFT && current.kind !== 'input')) {
    return goBack(state);
  }

  if (current.kind === 'input') {
    return ENTER_KEYS.has(key) ? submitName(state, current) : editName(current, key);
  }

  if (ENTER_KEYS.has(key)) {
    return current.kind === 'menu' ? choose(state, current) : confirm(state, current);
  }

  if (key === KEY_RIGHT && current.kind === 'menu') {
    return choose(state, current);
  }

  const index = nextSelection(key, current.selected, current.items.length - 1);
  return setSelection(state, current, index);
}

/**
 * Selects a clicked row. A menu row is also chosen; a preview button only gets focus.
 */
function selectOption(state: WizardState, index: number | undefined): Update {
  const { current } = state;
  if (current.kind === 'input' || index === undefined || current.items[index] === undefined) {
    return 'unchanged';
  }

  const update = setSelection(state, current, index);
  return current.kind === 'menu' ? choose(state, current) : update;
}

/**
 * Moves the selection, remembering it for saved menus.
 */
function setSelection(state: WizardState, page: Menu | Preview, index: number): Update {
  if (index === page.selected) {
    return 'unchanged';
  }

  page.selected = index;
  if (page.kind === 'menu' && isSaved(page.name)) {
    state.selected[page.name] = index;
    if (page.name === 'actions') {
      page.description = currentAction(state).description;
    }
  }

  return 'redraw';
}

/**
 * Whether a menu's selection is remembered.
 */
function isSaved(name: MenuName): name is SavedMenu {
  return name === 'actions' || name === 'agents' || name === 'images';
}

/**
 * A row's breadcrumb without the ` · ` the breadcrumb uses as separator: a box name without its
 * state and branch, a landing mode without its explanation, or a sign-in method.
 */
function crumb(name: MenuName, item: Item): string {
  if (name === 'boxes') {
    return item.value ?? item.label;
  }

  if (name === 'auth') {
    return item.label.replace(' · ', ', ');
  }

  return name === 'landing' ? (item.label.split(' · ')[0] ?? item.label) : item.label;
}

/**
 * Opens what the selected row leads to.
 */
function choose(state: WizardState, page: Menu): Update {
  const item = page.items[page.selected];
  if (item === undefined) {
    return 'unchanged';
  }

  const trail = [...page.trail, crumb(page.name, item)];
  switch (page.name) {
    case 'actions':
      return chooseAction(state, trail);
    case 'agents':
      return item.value === undefined ? 'unchanged' : chooseAgent(state, item.value, trail);
    case 'images': {
      const args = item.value === undefined ? ['image', 'build'] : ['image', 'build', item.value];
      return preview(state, { action: 'image', args, trail });
    }
    case 'boxes':
      return chooseBox(state, page, item, trail);
    case 'landing':
      return chooseLanding(state, page, item, trail);
    case 'auth':
      return chooseAuth(state, page, trail);
    case 'workspace':
      return preview(state, { action: 'workspace', args: (item.value ?? '').split(' '), trail });
    default:
      return 'unchanged';
  }
}

/**
 * Opens the second page of the selected action.
 */
function chooseAction(state: WizardState, trail: Array<string>): Update {
  const action = currentAction(state);
  if (action.badge === BADGES.noBoxes) {
    return 'unchanged';
  }

  state.flow = action.badge === BADGES.needsImage ? 'image' : action.name;
  switch (state.flow) {
    case 'run':
    case 'auth':
      return open(state, agentMenu(state, trail));
    case 'shell':
    case 'diff':
    case 'land':
    case 'stop':
    case 'rm':
      return openBoxes(state, state.flow, trail, state.flow === 'shell');
    case 'image':
      return open(state, imageMenu(state, trail));
    case 'workspace':
      return open(state, workspaceMenu(trail));
    case 'ls':
      return preview(state, { action: 'ls', args: ['ls'], trail });
    default:
      return 'unchanged';
  }
}

/**
 * Opens the box step for an agent, the sign-in methods for authentication, or previews an image
 * build that adds an agent the image lacks.
 */
function chooseAgent(state: WizardState, agent: string, trail: ReadonlyArray<string>): Update {
  if (state.flow === 'auth') {
    return open(state, authMenu(state, agent, trail));
  }

  const image = state.readiness?.image;
  if (image === undefined || image.includes(agent)) {
    return openBoxes(state, agent, trail, true);
  }

  const agents = AGENT_NAMES.filter((name) => name === agent || image.includes(name));
  return preview(state, { action: 'image', args: ['image', 'build', ...agents], trail });
}

/**
 * Previews the selected sign-in method and says what the command asks for.
 */
function chooseAuth(state: WizardState, page: Menu, trail: ReadonlyArray<string>): Update {
  const choice = agentChoices(state, page.subject ?? '')[page.selected];
  if (choice === undefined) {
    return 'unchanged';
  }

  const description = AUTH_PROMPTS[choice.kind];
  return preview(state, { action: 'auth', args: choice.args, trail, description });
}

/**
 * Offers the saved boxes for a verb, plus "New box…" when the verb can create one. Falls back to a
 * name editor when no box list could be read, or when a new box is the only choice.
 */
function openBoxes(
  state: WizardState,
  verb: string,
  trail: ReadonlyArray<string>,
  creates: boolean,
): Update {
  const { boxes } = state;
  if (boxes === undefined || boxes.length === 0) {
    return openName(state, verb, trail, creates && boxes !== undefined);
  }

  const existing = state.pickers.get(verb);
  if (existing !== undefined) {
    return open(state, existing);
  }

  const action = state.flow ?? 'run';
  const rows = boxes.map((box): Item => ({
    label: [box.name, box.state, box.branch].filter(Boolean).join(' · '),
    detail: commandText(workspaceArgs(state, action, [verb, box.name])),
    value: box.name,
  }));
  const create = { label: NEW_BOX, detail: 'Name a new box' };
  const picker = menu('boxes', trail, {
    title: 'Choose a box',
    description: creates ? 'Reopen a saved box, or create a new one.' : 'Choose a saved box.',
    items: creates ? [create, ...rows] : rows,
    subject: verb,
  });
  state.pickers.set(verb, picker);
  return open(state, picker);
}

/**
 * Previews the chosen box, asks for a new box name, or asks how to land the box.
 */
function chooseBox(
  state: WizardState,
  page: Menu,
  item: Item,
  trail: ReadonlyArray<string>,
): Update {
  const verb = page.subject ?? '';
  if (item.value === undefined) {
    return openName(state, verb, trail, true);
  }

  if (state.flow === 'land') {
    return open(state, landingMenu(state, item.value, trail));
  }

  const action = state.flow ?? 'run';
  const box = action === 'rm' ? state.boxes?.find(({ name }) => name === item.value) : undefined;
  return preview(state, {
    action,
    args: [verb, item.value],
    trail,
    boxConstraint: box === undefined ? undefined : { kind: 'remove', boxId: box.id },
  });
}

/**
 * Previews landing with the chosen mode, offering the matching review first.
 */
function chooseLanding(
  state: WizardState,
  page: Menu,
  item: Item,
  trail: ReadonlyArray<string>,
): Update {
  const box = page.subject ?? '';
  const flag = item.value ?? '';
  return preview(state, {
    action: 'land',
    args: landingArgs('land', box, flag),
    trail,
    review: landingArgs('diff', box, flag),
  });
}

/**
 * Validates the name and previews the command, or shows why the name is refused.
 */
function submitName(state: WizardState, page: Input): Update {
  const name = page.value.trim();
  const args = [page.verb];
  try {
    if (name) {
      args.push(validateBoxName(name));
    }

    checkNewName(state, page, name);
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }

    if (error.message === page.error) {
      return 'unchanged';
    }

    page.error = error.message;
    return 'redraw';
  }

  if (state.flow === 'land') {
    return open(state, landingMenu(state, name, page.trail));
  }

  return preview(state, { action: state.flow ?? 'run', args, trail: page.trail });
}

/**
 * A new box needs a name that no saved box has.
 */
function checkNewName(state: WizardState, page: Input, name: string): void {
  if (!page.required) {
    return;
  }

  if (!name) {
    throw new Error('Enter a name for the new box.');
  }

  if (state.boxes?.some((box) => box.name === name)) {
    throw new Error(`A box named ${name} already exists. Go back to choose it.`);
  }
}
