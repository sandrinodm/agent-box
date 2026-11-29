/**
 * The explicitly selected integration strategy. Fast-forward is the default.
 */
export type LandingMode = 'fast-forward' | 'merge' | 'squash';

/**
 * Validate one landing mode from persisted review evidence.
 */
export const isLandingMode = (value: string | undefined): value is LandingMode =>
  value === 'fast-forward' || value === 'merge' || value === 'squash';
