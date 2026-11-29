import type { Vm } from './machine.ts';
import type { Smolvm } from './smolvm.ts';
import type { MachineCredential, MachineStatus } from './status.ts';

type Mutable<Value> = { -readonly [Key in keyof Value]: Value[Key] };

/**
 * A machine status a test fake can update in place as its machine starts, stops or is relabelled.
 */
export type FakeStatus = Mutable<Omit<MachineStatus, 'labels' | 'hosts' | 'credentials'>> & {
  labels: Record<string, string>;
  hosts: Array<string>;
  credentials: Array<MachineCredential>;
};

/**
 * A backend whose operations a test can replace one at a time.
 */
export type FakeSmolvm = Mutable<Smolvm>;

/**
 * A machine whose operations a test can replace one at a time.
 */
export type FakeVm = Mutable<Vm>;
