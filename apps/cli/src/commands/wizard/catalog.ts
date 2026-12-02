import type { AGENT_NAMES } from '../../agents.ts';

/**
 * The image build command, also the preview for all available agents.
 */
export const IMAGE_BUILD = 'abx image build';

/**
 * Where to look for boxes of other workspaces.
 */
const LIST_ALL = 'Use abx ls --all to list boxes across workspaces.';

/**
 * What a scratch box is, shown once at the top of every page outside Git.
 */
export const SCRATCH_HEADER =
  'Scratch boxes start with an empty /work that persists. Host files stay on the host.';

/**
 * Badges shown after a row label.
 */
export const BADGES = {
  /**
   * The image build while no image is installed.
   */
  required: 'required',

  /**
   * Setting up authentication while no agent in the image has a saved sign-in.
   */
  recommended: 'recommended',

  /**
   * An action that starts a box while no image is installed.
   */
  needsImage: 'needs an image',

  /**
   * An action that needs a saved box while the workspace has none. Choosing it does nothing.
   */
  noBoxes: 'no boxes',

  /**
   * An agent the installed image does not contain.
   */
  notInImage: 'not in image',

  /**
   * An agent in the image without a saved sign-in.
   */
  noSignIn: 'no sign-in',
} as const;

/**
 * The first-page actions in menu order. `detail` is the command shown under the selected row.
 */
export const ACTIONS = [
  {
    name: 'run',
    description:
      'Start a coding agent in an isolated box. New boxes start from your current Git commit.',
    label: 'Launch an agent',
    detail: 'abx run',
  },
  {
    name: 'shell',
    description: 'Open a terminal inside a box. A new box starts from your current Git commit.',
    label: 'Open a shell',
    detail: 'abx shell',
  },
  {
    name: 'diff',
    description: 'Review committed changes from a box before bringing them into your checkout.',
    label: 'Review work',
    detail: 'abx diff',
  },
  {
    name: 'land',
    description:
      "Bring a box's reviewed commits into your checkout. Review them with the same mode first.",
    label: 'Land work',
    detail: 'abx land',
  },
  {
    name: 'ls',
    description: 'See the boxes in this checkout and whether they are running. ' + LIST_ALL,
    label: 'List boxes',
    detail: 'abx ls',
  },
  {
    name: 'stop',
    description: 'Stop a box and keep its disk. Running boxes are listed first.',
    label: 'Stop a box',
    detail: 'abx stop',
  },
  {
    name: 'rm',
    description:
      'Delete a box: its VM and disk are deleted, and its record and transcripts are archived. ' +
      'A running box or one with unlanded commits needs --force, which the preview does not add.',
    label: 'Delete a box',
    detail: 'abx rm',
  },
  {
    name: 'auth',
    description:
      'Choose how an agent signs in. The command saves the choice on this machine and prompts ' +
      'on the terminal for anything it needs.',
    label: 'Set up authentication',
    detail: 'abx auth set',
  },
  {
    name: 'image',
    description:
      'Prepare the guest image used for new boxes. Building it can download agents and packages.',
    label: 'Build an image',
    detail: IMAGE_BUILD,
  },
  {
    name: 'workspace',
    description: 'See which workspace this folder belongs to, or list every workspace.',
    label: 'Workspace',
    detail: 'abx workspace',
  },
] as const;

/**
 * A first-page action.
 */
export type ActionName = (typeof ACTIONS)[number]['name'];

/**
 * Descriptions that replace the Git wording outside a checkout.
 */
export const SCRATCH_DESCRIPTIONS: Partial<Record<ActionName, string>> = {
  /**
   * Launching outside Git.
   */
  run: 'Start a coding agent in a scratch box.',

  /**
   * Opening a shell outside Git.
   */
  shell: 'Open a terminal inside a scratch box.',

  /**
   * Listing scratch boxes.
   */
  ls: 'See scratch boxes for this directory and whether they are running. ' + LIST_ALL,
};

/**
 * Actions that only make sense in a Git checkout.
 */
export const GIT_ONLY: ReadonlyArray<ActionName> = ['diff', 'land'];

/**
 * Actions that work only on a saved box.
 */
export const NEEDS_BOX: ReadonlyArray<ActionName> = ['diff', 'land', 'stop', 'rm'];

/**
 * Actions that start a box and so need an image.
 */
export const STARTS_BOX: ReadonlyArray<ActionName> = ['run', 'shell'];

/**
 * Display names of the built-in agents.
 */
export const AGENT_LABELS = {
  /**
   * Anthropic's agent.
   */
  claude: 'Claude Code',

  /**
   * OpenAI's agent.
   */
  codex: 'Codex',

  /**
   * The OpenCode agent.
   */
  opencode: 'OpenCode',

  /**
   * The Pi agent.
   */
  pi: 'Pi',

  /**
   * Google's agent.
   */
  agy: 'Antigravity',

  /**
   * Cursor's agent.
   */
  cursor: 'Cursor',
} satisfies Record<(typeof AGENT_NAMES)[number], string>;

/**
 * Landing modes with one line each; `value` is the flag diff and land take.
 */
export const LANDING_MODES = [
  { label: "Fast-forward · move your branch to the box's commits", value: '' },
  { label: "Squash · stage the box's final tree for one commit you make", value: '--squash' },
  { label: 'Merge · join both histories with a merge commit', value: '--merge' },
] as const;

/**
 * The second page of the workspace action.
 */
export const WORKSPACE_ITEMS = [
  { label: 'This folder', detail: 'abx workspace', value: 'workspace' },
  { label: 'All workspaces', detail: 'abx workspace ls', value: 'workspace ls' },
] as const;

/**
 * What an auth command asks for, by how the agent signs in.
 */
export const AUTH_PROMPTS = {
  /**
   * An API key or token, prompted for unless a reference is given.
   */
  credential:
    'abx auth set prompts on this terminal for the secret and saves it in the keychain. ' +
    'Add --from URI to save a secret reference instead.',

  /**
   * A login the agent's client keeps on this machine.
   */
  'host-login':
    "abx auth login opens the agent's own sign-in on this machine and prompts on this terminal.",

  /**
   * A login the agent keeps inside the box.
   */
  'native-login':
    'abx auth set saves the choice. The agent asks you to sign in inside the box when it starts.',
} as const;
