/**
 * Reasons the current offline image cannot be used:
 *
 * - `image-missing`: no image has been built yet.
 * - `image-invalid`: the image descriptor is unreadable or malformed.
 * - `image-changed`: the pack differs from the digest recorded when it was verified.
 */
export type ImageErrorCode = 'image-missing' | 'image-invalid' | 'image-changed';

/**
 * An image store failure with a stable code. The message describes what happened and never names a
 * command; callers add their own remediation.
 */
export class ImageError extends Error {
  /**
   * Stable machine-readable reason classifying why the image cannot be used.
   */
  readonly code: ImageErrorCode;

  constructor(code: ImageErrorCode, message: string) {
    super(message);
    this.name = 'ImageError';
    this.code = code;
  }
}
