import type { ArchiveHash, InstallAgentPayload, NpmNativeTarball } from './types.ts';

import { isRecord, oneOf, str, strList } from './json.ts';
import { GUEST_ARCHES, NPM_LOCK_PROFILES } from './types.ts';

/**
 * Allowed archive hash algorithm names.
 */
const ARCHIVE_HASHES: ReadonlyArray<ArchiveHash> = ['sha256', 'sha512'];

/**
 * Decodes the installer payload and throws when an installer kind or field is invalid.
 */
export function decodeInstallAgent(raw: unknown): InstallAgentPayload {
  if (!isRecord(raw)) {
    throw new Error('Expected object for install-agent');
  }

  const kind = str(raw, 'kind');
  if (kind === 'npm-lock') {
    return {
      kind,
      profile: oneOf(raw, 'profile', NPM_LOCK_PROFILES),
      target: str(raw, 'target'),
      executable: str(raw, 'executable'),
    };
  }

  if (kind === 'npm-tarball') {
    const payload = {
      kind,
      url: str(raw, 'url'),
      integrity: str(raw, 'integrity'),
      registry: str(raw, 'registry'),
    } satisfies InstallAgentPayload;
    return raw.native === undefined ? payload : { ...payload, native: decodeNpmNative(raw.native) };
  }

  if (kind === 'tarball') {
    return {
      kind: 'tarball',
      url: str(raw, 'url'),
      hash: oneOf(raw, 'hash', ARCHIVE_HASHES),
      digest: str(raw, 'digest'),
      member: str(raw, 'member'),
      executable: str(raw, 'executable'),
      guestArch: oneOf(raw, 'guestArch', GUEST_ARCHES),
    };
  }

  if (kind === 'directory-tarball') {
    return {
      kind: 'directory-tarball',
      url: str(raw, 'url'),
      hash: oneOf(raw, 'hash', ARCHIVE_HASHES),
      digest: str(raw, 'digest'),
      root: str(raw, 'root'),
      launcher: str(raw, 'launcher'),
      target: str(raw, 'target'),
      executable: str(raw, 'executable'),
      guestArch: oneOf(raw, 'guestArch', GUEST_ARCHES),
      requiredFiles: strList(raw.requiredFiles, 'requiredFiles'),
    };
  }

  throw new Error(`Unsupported install-agent kind: ${kind}`);
}

/**
 * Decodes and validates the optional native sub-package block of an `npm-tarball` payload.
 */
function decodeNpmNative(raw: unknown): NpmNativeTarball {
  return {
    url: str(raw, 'url'),
    integrity: str(raw, 'integrity'),
    packageName: str(raw, 'packageName'),
    executable: str(raw, 'executable'),
    guestArch: oneOf(raw, 'guestArch', GUEST_ARCHES),
    launcher: str(raw, 'launcher'),
    target: str(raw, 'target'),
    symlink: str(raw, 'symlink'),
  };
}
