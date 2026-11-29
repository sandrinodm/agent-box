import type { FakeSmolvm, FakeStatus } from '@agent-box/smolvm/testing';

import { networkPolicy } from '@agent-box/network';
import { expectedNetEvidence } from '@agent-box/network/testing';

import type { Box } from './state.ts';

import { boxLabels, machineName } from './machine.ts';
import { mountedStatus, sharedMounts } from './state.fixture.ts';
import { newBox } from './state.ts';

/**
 * The repository identity shared by the stop fixtures.
 */
export const REPO_ID = '28045097-e2ed-44dd-b112-cc85eea9059a';

/**
 * A lock that is always free.
 */
export { LOCK } from '../lock.fixture.ts';

const BASE = '7ed015a773180ed678a1a024d4f374ba20b0228c';

/**
 * One recorded stop request against the fake backend.
 */
export type Stop = { name: string; force: boolean };

/**
 * The offline policy every stop fixture box is created with.
 */
export const OFFLINE_POLICY = networkPolicy('off', []);

/**
 * Builds an offline box without agents or credentials, held only in memory. Its transcript path is
 * a placeholder; `storeBox` gives a stored box its real one.
 */
export const makeBox = (name: string): Box => ({
  ...newBox({
    workspaceId: REPO_ID,
    name,
    workspacePath: '/src/app',
    base: BASE,
    template: 'template-abcdef',
    network: OFFLINE_POLICY,
    agents: [],
    bindings: [],
  }),
  transcripts: `/abx-test/${name}/transcripts`,
});

/**
 * Describes a running machine whose labels match the box.
 */
export const statusFor = (box: Box): FakeStatus => ({
  state: 'running',
  reportedState: 'running',
  name: machineName(box),
  labels: boxLabels(box),
  network: false,
  hosts: [],
  credentials: [],
  ...mountedStatus(box),
  ports: 0,
  additionalEgress: false,
  hostAttachments: false,
});

const unexpected = (): never => {
  throw new Error('Stopping attempted to run an unexpected machine command.');
};

/**
 * Builds a backend that records stops and throws for every other machine command.
 */
export const makeBackend = (statuses: Array<FakeStatus>, calls: Array<Stop>): FakeSmolvm => {
  return {
    create: unexpected,
    delete: unexpected,
    list: () => statuses,
    status: (name) => statuses.find((status) => status.name === name),
    networkEvidence: (status) => expectedNetEvidence(OFFLINE_POLICY, status, sharedMounts(status)),
    pack: unexpected,
    setLabel: unexpected,
    disableNetwork: unexpected,
    machine: (name) => ({
      start: unexpected,
      exec: unexpected,
      copyTo: unexpected,
      copyFrom: unexpected,
      invocation: unexpected,
      refreshCredential: unexpected,
      removeCredential: unexpected,
      stop: (options) => {
        calls.push({ name, force: options?.force ?? false });
      },
    }),
  };
};
