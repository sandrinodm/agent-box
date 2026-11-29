import type { AgentAdapter, BoundAuthMode } from '@agent-box/agent-api';
import type { HostTarget } from '@agent-box/host-platform';
import type { Smolvm } from '@agent-box/smolvm';

import { detectHostTarget } from '@agent-box/host-platform';
import { PINNED_BACKEND } from '@agent-box/smolvm';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  GROUP_OR_OTHER_WRITE,
  readPrivateFile,
  syncDirectory,
  writePrivateFile,
} from '../../private-files.ts';
import { machineScope } from './machine-scope.ts';
import { isTemplateId, templateDirectory } from './template-lock.ts';

/**
 * The complete lowercase SHA-256 encoding for the host scope and image digest.
 */
const SHA256_DIGEST = /^[a-f0-9]{64}$/u;

/**
 * Upper bound on a receipt read, including every scope field and the pack digest.
 */
const MAX_RECEIPT_BYTES = 512;

/**
 * The historical macOS platform reused the original digest-only receipt slot.
 */
const LEGACY_SCOPE = 'darwin\narm64\nsmolvm\nsmolvm 1.37.0\nvirtio-net';

/**
 * Trusted execution context for checking a template's credential evidence.
 */
export type ReceiptHost = {
  /**
   * Checked state directory containing the immutable template.
   */
  home: string;

  /**
   * Target selected at command entry, defaulting to the executing host.
   */
  target?: HostTarget;

  /**
   * Identity obtained by opening or probing the engine.
   */
  backend: Pick<Smolvm, 'identity'>;
};

/**
 * One evidence slot and its exact expected versioned header.
 */
type Receipt = {
  /**
   * Private filename selected for this template, policy and host/backend scope.
   */
  path: string;

  /**
   * Canonical header followed immediately by the lowercase pack digest.
   */
  prefix: string;

  /**
   * Obsolete platform-only receipt slot to clear when verification is repeated.
   */
  previousPath: string;
};

/**
 * Selects a receipt using only the executing host, opened backend and requested template/policy.
 */
export function authReceipt(
  host: ReceiptHost,
  template: string,
  agent: AgentAdapter,
  mode: BoundAuthMode,
): Receipt {
  const { os, arch } = host.target ?? detectHostTarget();
  const backend = host.backend.identity;
  const knownHost =
    (arch === 'arm64' && os === 'darwin') ||
    (os === 'linux' && (arch === 'arm64' || arch === 'x64'));
  if (
    !knownHost ||
    !isTemplateId(template) ||
    backend?.implementation !== PINNED_BACKEND.implementation ||
    backend.version !== PINNED_BACKEND.version ||
    backend.network !== PINNED_BACKEND.network
  ) {
    throw new Error('Unknown host or backend for authentication verification.');
  }

  const machine = machineScope();
  if (machine === undefined || !SHA256_DIGEST.test(machine)) {
    throw new Error(
      'Could not determine the local machine identity for authentication verification.',
    );
  }

  const fingerprint = policyFingerprint(agent, mode, backend.version);
  const scope = [os, arch, backend.implementation, backend.version, backend.network].join('\n');
  const prefix = ['abx-provider-v3', scope, machine, template, fingerprint, ''].join('\n');
  const key = createHash('sha256').update(prefix).digest('hex');
  const directory = templateDirectory(host.home, template);
  return {
    path: join(directory, 'auth-' + key + '.verified'),
    prefix,
    previousPath: join(
      directory,
      'auth-' + previousKey(scope, template, fingerprint) + '.verified',
    ),
  };
}

/**
 * Reads only the exact bounded encoding for the selected machine and policy.
 */
export function readReceipt(receipt: Receipt): string | undefined {
  const content = readPrivateFile(receipt.path, {
    maxBytes: MAX_RECEIPT_BYTES,
    forbiddenMode: GROUP_OR_OTHER_WRITE,
    singleLink: false,
  });
  if (content === undefined) {
    return undefined;
  }

  const digest = content.slice(receipt.prefix.length);
  return content.startsWith(receipt.prefix) && SHA256_DIGEST.test(digest) ? digest : undefined;
}

/**
 * Atomically publishes the verified digest together with the exact versioned identity.
 */
export function writeReceipt(receipt: Receipt, digest: string): void {
  writePrivateFile(receipt.path, receipt.prefix + digest, { durable: false });
}

/**
 * Removes a receipt and makes the removal durable before any verification work starts. A missing
 * receipt is not an error.
 */
export const revokeReceipt = (path: string): void => {
  rmSync(path, { force: true });
  syncDirectory(dirname(path));
};

/**
 * Computes the historical receipt slot for cleanup during verification.
 */
function previousKey(scope: string, template: string, fingerprint: string): string {
  if (scope === LEGACY_SCOPE) {
    return fingerprint;
  }

  const prefix = ['abx-provider-v2', scope, template, fingerprint, ''].join('\n');
  return createHash('sha256').update(prefix).digest('hex');
}

/**
 * Ordered adapter fields shared with the original policy fingerprint.
 */
function policyFingerprint(agent: AgentAdapter, mode: BoundAuthMode, version: string): string {
  // Use ordered scalar fields so receipts are portable between native and TS runtimes.
  // Increment the revision when verifier semantics or the delivery contract changes.
  const identity = [
    'abx-provider-v1',
    version,
    agent.id,
    agent.executable ?? agent.id,
    agent.install.version,
    mode.provider,
    mode.mode,
    mode.kind === 'host-login' ? mode.client.agent : '',
    mode.credential.name,
    mode.credential.env,
    mode.credential.host,
    mode.hosts ?? [],
    mode.guestArgs ?? [],
    mode.prepareGuest ?? [],
    environmentPairs(agent.environment),
    environmentPairs(mode.environment),
    environmentPairs(mode.probe?.environment),
    mode.probe?.args ?? [],
  ];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/**
 * Keeps environment entries in the same order in native and TypeScript verifiers.
 */
function environmentPairs(environment: Readonly<Record<string, string>> = {}) {
  return Object.keys(environment)
    .toSorted()
    .map((key) => [key, environment[key]]);
}
