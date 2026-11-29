import type { BoxDispatchConstraint } from '../command.ts';
import type { ActionName } from './catalog.ts';
import type { Input, Preview, Update, WizardOutcome, WizardState, WizardView } from './types.ts';

import { boxNameGuide, commandText, workspaceArgs } from './pages.ts';

/**
 * The preview buttons, in order.
 */
const CONFIRMATION = [
  { label: 'Print command', detail: 'Print it and exit' },
  { label: 'Run command', detail: 'Execute it now' },
];

/**
 * Removal requires the identity of a saved box selected from the picker.
 */
const REMOVE_PRINT_ONLY = 'The wizard could not read the saved box. You can print the command.';

/**
 * The index of the extra preview button that opens the matching review.
 */
const REVIEW_FIRST = CONFIRMATION.length;

/**
 * Shows a page, remembering the current one for Esc.
 */
export function open(state: WizardState, page: WizardView): Update {
  if (state.header !== undefined) {
    page.header = state.header;
  }

  state.history.push(state.current);
  state.current = page;
  return 'redraw';
}

/**
 * Returns to the previous page.
 */
export function goBack(state: WizardState): Update {
  const previous = state.history.pop();
  if (previous === undefined) {
    return 'unchanged';
  }

  state.current = previous;
  return 'redraw';
}

/**
 * Opens the name editor for a verb, restoring its draft.
 */
export function openName(
  state: WizardState,
  verb: string,
  trail: ReadonlyArray<string>,
  required: boolean,
): Update {
  const key = (required ? 'new:' : '') + verb;
  const existing = state.drafts.get(key);
  if (existing !== undefined) {
    return open(state, existing);
  }

  const input: Input = {
    kind: 'input',
    title: required ? 'New box name' : 'Box name (optional)',
    description: boxNameGuide(state.mode, verb, required),
    verb,
    trail,
    value: '',
    cursor: 0,
    required,
  };
  state.drafts.set(key, input);
  return open(state, input);
}

/**
 * Opens the preview of a command. `description` replaces the action's own.
 */
export function preview(
  state: WizardState,
  page: {
    action: ActionName;
    args: ReadonlyArray<string>;
    trail: ReadonlyArray<string>;
    description?: string;
    review?: ReadonlyArray<string>;
    boxConstraint?: BoxDispatchConstraint | undefined;
  },
): Update {
  const { action, trail, review, boxConstraint } = page;
  const args = workspaceArgs(state, action, page.args);
  const printOnly = action === 'rm' && boxConstraint === undefined;
  const description = printOnly
    ? REMOVE_PRINT_ONLY
    : (page.description ?? state.actions.find(({ name }) => name === action)?.description);
  const reviewArgs = review === undefined ? undefined : workspaceArgs(state, 'diff', review);
  let items = printOnly ? CONFIRMATION.slice(0, 1) : CONFIRMATION;
  if (reviewArgs !== undefined) {
    items = [...items, { label: 'Review first', detail: commandText(reviewArgs) }];
  }

  return open(state, {
    kind: 'preview',
    title: 'Preview command',
    trail,
    description,
    command: commandText(args),
    args,
    action,
    review: reviewArgs,
    boxConstraint,
    items,
    selected: 0,
  });
}

/**
 * Prints or runs the previewed command, or opens the review a land preview offers.
 */
export function confirm(state: WizardState, page: Preview): Update | WizardOutcome {
  const { selected, command, args, review, boxConstraint } = page;
  if (selected === REVIEW_FIRST && review !== undefined) {
    const trail = [...page.trail, 'Review first'];
    return open(state, {
      ...page,
      trail,
      description: state.actions.find(({ name }) => name === 'diff')?.description,
      command: commandText(review),
      args: [...review],
      action: 'diff',
      review: undefined,
      boxConstraint: undefined,
      items: CONFIRMATION,
      selected: 0,
    });
  }

  if (selected === 0) {
    return { kind: 'keep', command, args };
  }

  if (boxConstraint === undefined) {
    return { kind: 'run', command, args };
  }

  return { kind: 'run', command, args, boxConstraint };
}
