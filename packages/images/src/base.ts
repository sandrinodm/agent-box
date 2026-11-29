import type { GuestArch } from '@agent-box/host-platform';

/**
 * Reviewed OCI child manifests for native Linux builders.
 */
export const BASE_IMAGES: Readonly<Partial<Record<GuestArch, string>>> = {
  /**
   * AMD64 child of the same Bookworm index as the ARM64 base.
   */
  amd64:
    'docker.io/library/node:24-bookworm-slim@sha256:' +
    'e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1',

  /**
   * Debian Bookworm with Node 24 for ARM64.
   */
  arm64:
    'docker.io/library/node:24-bookworm-slim@sha256:' +
    '221646a62126710eec41d5acdb3e220ce1f16fa0a5ae223ebe339853a78b4824',
};

/**
 * Build-only package mirrors. Runtime boxes receive their own network policy.
 */
export const DEBIAN_MIRROR = 'deb.debian.org';

/**
 * Public npm registry used only during a template build.
 */
export const NPM_REGISTRY = 'registry.npmjs.org';

export { CLEAN_BASE, PREPARE_BASE } from './generated/scripts.gen.ts';
