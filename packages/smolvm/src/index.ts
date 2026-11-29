export { probeBackend, PINNED_BACKEND, SUPPORTED_VERSION } from './backend.ts';
export type { BackendIdentity, BackendProbe, CommandResult } from './backend.ts';
export type { BufferedExecOptions, ExecOptions } from './exec.ts';
export type { MachineNetwork, MachineNetworkEvidence } from './machine-network.ts';
export {
  DEFAULT_MACHINE_SIZE,
  exactHostPattern,
  RESTRICTED_NETWORK_BACKEND,
  SMALL_MACHINE_SIZE,
} from './machine-spec.ts';
export type {
  MachineBinding,
  MachineMount,
  MachineNetworkSpec,
  MachineSize,
  MachineSource,
  MachineSpec,
} from './machine-spec.ts';
export type { Invocation, Vm } from './machine.ts';
export { escapeOutput } from './output.ts';
export { createSmolvm } from './smolvm.ts';
export type { Smolvm } from './smolvm.ts';
export type { MachineCredential, MachineShare, MachineState, MachineStatus } from './status.ts';
