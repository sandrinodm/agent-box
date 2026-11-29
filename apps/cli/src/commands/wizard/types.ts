import type { BoxDispatchConstraint } from '../command.ts';
import type { AuthRouteStatus } from './auth-choices.ts';
import type { ActionName } from './catalog.ts';

/**
 * One selectable row in a menu or preview screen.
 */
export type Item = {
  /**
   * Primary row text shown in the picker list.
   */
  label: string;

  /**
   * Secondary line shown in the footer when the row is highlighted on a roomy terminal.
   */
  detail?: string;

  /**
   * Short status tag appended after the label, such as `needs image` or `no sign-in`.
   */
  badge?: string | undefined;

  /**
   * Underlying agent, box, or option identifier; omitted for synthetic rows such as "New box…".
   */
  value?: string;
};

/**
 * A first-page row.
 */
export type Action = Item & { name: ActionName; description: string };

/**
 * The workspace selected by checkout discovery or explicitly forced by --no-git.
 */
export type WizardMode = 'git' | 'scratch' | 'forced-scratch';

/**
 * What the host reported before the first draw.
 */
export type WizardReadiness = {
  /**
   * The agents in the installed image, or undefined without an image.
   */
  image: ReadonlyArray<string> | undefined;

  /**
   * The agents in the image with a saved sign-in.
   */
  ready: ReadonlyArray<string>;

  /**
   * The route statuses of `abx auth status --json` by agent, when they could be read.
   */
  auth?: Readonly<Record<string, ReadonlyArray<AuthRouteStatus>>> | undefined;
};

/**
 * A saved box of the current workspace.
 */
export type WizardBox = {
  /**
   * The UUID saved with the box.
   */
  id: string;

  /**
   * The box name.
   */
  name: string;

  /**
   * The machine state, or undefined when smolvm could not be asked.
   */
  state?: string | undefined;

  /**
   * The Git task branch, or undefined for a scratch box.
   */
  branch?: string | undefined;
};

/**
 * The workspace and what was read from the host. Without `readiness` the wizard shows no badges;
 * without `boxes` it asks for a box name instead of offering a picker.
 */
export type WizardOptions = {
  /**
   * The workspace kind.
   */
  mode: WizardMode;

  /**
   * The directory chosen with -C, which previews repeat.
   */
  directory?: string | undefined;

  /**
   * Readiness for badges, or undefined to show none.
   */
  readiness?: WizardReadiness | undefined;

  /**
   * The saved boxes for the picker, or undefined to ask for a name instead.
   */
  boxes?: ReadonlyArray<WizardBox> | undefined;
};

/**
 * The workspace kind and the directory chosen with -C, which previews must repeat.
 */
export type WorkspaceChoice = {
  /**
   * Workspace discovery result or explicit scratch override.
   */
  mode: WizardMode;

  /**
   * Working directory passed with `-C` that previewed commands must repeat.
   */
  directory?: string | undefined;
};

/**
 * What every page shows above its controls.
 */
export type ViewContent = {
  /**
   * The rows chosen to reach the page.
   */
  trail: ReadonlyArray<string>;

  /**
   * The page title.
   */
  title: string;

  /**
   * What the page or its selected row does.
   */
  description?: string | undefined;

  /**
   * One line of context shown on every page, such as what a scratch box is.
   */
  header?: string | undefined;
};

/**
 * A list of rows to choose from.
 */
export type MenuView = ViewContent & {
  kind: 'menu';
  items: ReadonlyArray<Item>;
  selected: number;
};

/**
 * A box name editor.
 */
export type InputView = ViewContent & {
  kind: 'input';
  value: string;
  cursor: number;
  error?: string;
};

/**
 * A command and the buttons that print or run it.
 */
export type PreviewView = ViewContent & {
  kind: 'preview';
  command: string;
  items: ReadonlyArray<Item>;
  selected: number;
};

/**
 * Menus whose selection is remembered when they are opened again.
 */
export type SavedMenu = 'actions' | 'agents' | 'images';

/**
 * Every menu.
 */
export type MenuName = SavedMenu | 'boxes' | 'landing' | 'auth' | 'workspace';

/**
 * A menu. `subject` is the verb of a box picker, the box of a landing menu, or the agent of an auth
 * menu.
 */
export type Menu = MenuView & { name: MenuName; subject?: string };

/**
 * A box name editor. `required` names a new box next to a picker of existing ones; otherwise a
 * blank name leaves the choice to the command.
 */
export type Input = InputView & { verb: string; required?: boolean | undefined };

/**
 * A preview of `args`. `review` is the matching diff a land preview offers to open first.
 */
export type Preview = PreviewView & {
  args: Array<string>;
  action?: ActionName;
  review?: ReadonlyArray<string> | undefined;
  boxConstraint?: BoxDispatchConstraint | undefined;
};

/**
 * The current screen. Selection indices and the input cursor start at zero.
 */
export type WizardView = Menu | Input | Preview;

/**
 * Everything the wizard remembers between keys.
 */
export type WizardState = {
  /**
   * The workspace kind.
   */
  mode: WizardMode;

  /**
   * The directory chosen with -C.
   */
  directory: string | undefined;

  /**
   * Readiness for badges, if it could be read.
   */
  readiness: WizardReadiness | undefined;

  /**
   * The saved boxes, running first, if they could be read.
   */
  boxes: ReadonlyArray<WizardBox> | undefined;

  /**
   * The line shown at the top of every page.
   */
  header: string | undefined;

  /**
   * The first-page rows.
   */
  actions: ReadonlyArray<Action>;

  /**
   * The action chosen on the first page, whose command the following pages build.
   */
  flow: ActionName | undefined;

  /**
   * The page on screen.
   */
  current: WizardView;

  /**
   * The remembered selection of each saved menu.
   */
  selected: Record<SavedMenu, number>;

  /**
   * Box pickers by verb, kept so going back restores their selection.
   */
  pickers: Map<string, Menu>;

  /**
   * Name editors by verb, kept so going back restores a draft.
   */
  drafts: Map<string, Input>;

  /**
   * The pages Esc returns to.
   */
  history: Array<WizardView>;
};

/**
 * Whether a key changed the page.
 */
export type Update = 'unchanged' | 'redraw';

/**
 * The exit action and, on confirmation, the preview text and its original argv.
 */
export type WizardOutcome =
  | 'cancel'
  | { kind: 'keep'; command: string; args: Array<string> }
  | { kind: 'run'; command: string; args: Array<string>; boxConstraint?: BoxDispatchConstraint };

/**
 * The wizard as its terminal loop drives it.
 */
export type Wizard = {
  /**
   * The page to draw.
   */
  view: () => WizardView;

  /**
   * Whether the current page leads to a command that needs a usable checkout.
   */
  needsCheckout: () => boolean;

  /**
   * Applies one key.
   */
  handleKey: (key: number) => Update | WizardOutcome;

  /**
   * Applies a click on a row.
   */
  selectOption: (index: number | undefined) => Update;
};
