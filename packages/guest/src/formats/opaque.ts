/**
 * Returns raw opaque credential bytes unchanged.
 */
export const extractOpaqueGrant = (bytes: Buffer): Buffer => {
  return bytes;
};

/**
 * Replaces the opaque credential file with `next`, or returns `undefined` to remove it.
 */
export const mergeOpaqueGrant = (
  _current: Buffer | undefined,
  next: Buffer | undefined,
): Buffer | undefined => {
  return next;
};
