import { flag } from '../flags.ts';

/**
 * Option names shared by the auth subcommands.
 */
export const AUTH_FLAG_NAMES = {
  /**
   * Selects the upstream provider when more than one offers the chosen mode.
   */
  provider: '--provider',

  /**
   * Selects the authentication or login method; defaults to the agent's `defaultAuthMode`.
   */
  mode: '--mode',

  /**
   * Selects how the credential reaches a box (`masked`, `global`, or `local`).
   */
  access: '--access',

  /**
   * Supplies a secret reference URI instead of prompting for a keyring secret.
   */
  from: '--from',

  /**
   * Names a host-managed login profile to create or select.
   */
  profile: '--profile',

  /**
   * Sets the `OWNER/REPO` target for an explicit GitHub credential mapping.
   */
  repo: '--repo',

  /**
   * Sets the absolute host checkout path for an explicit GitHub credential mapping.
   */
  checkout: '--checkout',

  /**
   * Requests machine-readable JSON output on stdout.
   */
  json: '--json',
} as const;

/**
 * Selects the upstream provider when several offer the same mode.
 */
export const PROVIDER_FLAG = flag(
  AUTH_FLAG_NAMES.provider,
  'Select the upstream provider for this agent. Needed only when several providers offer the mode.',
  { value: 'PROVIDER' },
);

/**
 * Selects the login method.
 */
export const MODE_FLAG = flag(AUTH_FLAG_NAMES.mode, 'Select a login method.', {
  value: 'MODE',
  default: "the agent's default mode, listed by abx help auth <agent>",
});

/**
 * Selects how the credential reaches a box.
 */
export const ACCESS_FLAG = flag(
  AUTH_FLAG_NAMES.access,
  'Use host-managed (masked), shared guest-profile (global) or box-local (local) access. ' +
    'Needed only when the mode offers several routes.',
  { choices: ['masked', 'global', 'local'] },
);

/**
 * Saves a secret reference instead of prompting for a keyring secret.
 */
export const FROM_FLAG = flag(
  AUTH_FLAG_NAMES.from,
  'Save a secret reference. Omitting it for an API key or token prompts for it on a terminal.',
  { value: 'URI' },
);

/**
 * Names a host-managed login profile.
 */
export const PROFILE_FLAG = flag(
  AUTH_FLAG_NAMES.profile,
  'Name the host-managed login profile. With abx auth set, select an existing one.',
  { value: 'NAME' },
);

/**
 * Names the GitHub repository of a mapping.
 */
export const REPO_FLAG = flag(
  AUTH_FLAG_NAMES.repo,
  'Set the GitHub repository for an explicit mapping (github only).',
  { value: 'OWNER/REPO' },
);

/**
 * Names the host checkout of a GitHub mapping.
 */
export const CHECKOUT_FLAG = flag(
  AUTH_FLAG_NAMES.checkout,
  'Set the absolute path of the existing host checkout for the mapping (github only).',
  { value: 'PATH' },
);
