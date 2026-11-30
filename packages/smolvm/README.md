# @agent-box/smolvm

Runs the pinned `smolvm` binary. Other packages call this instead of spawning `smolvm` themselves.

```ts
import { createSmolvm } from '@agent-box/smolvm';

const smolvm = createSmolvm();
const vm = smolvm.machine('fix-auth');

vm.start();
vm.exec(['ls', '/work']);
```

`createSmolvm()` rejects any version other than `smolvm 1.37.7`. `probeBackend()` runs the same check and returns the result instead of throwing. `abx status` uses that.

`machine(name)` returns `start`, `stop`, `exec`, `copyTo`, and `copyFrom`. The handle also has `create`, `list`, `status`, `networkEvidence`, `pack`, `delete`, `setLabel`, and `disableNetwork`. `escapeOutput` makes backend and guest text safe to print.

## Lookup

The binary is not taken from `PATH`. `ABX_SMOLVM`, when set, must be an absolute path and replaces the search.

| Order | macOS                      | Linux                   |
| ----- | -------------------------- | ----------------------- |
| 1     | `~/.local/bin/smolvm`      | `~/.local/bin/smolvm`   |
| 2     | `/opt/homebrew/bin/smolvm` | `/usr/local/bin/smolvm` |
| 3     | `/usr/local/bin/smolvm`    | `/opt/smolvm/smolvm`    |

On Linux the resolved file must be the unmodified 1.37.7 wrapper, and it must live under `~/.smolvm` or `/opt/smolvm`. `smolvm-bin` must be a native ELF.

## Calls

Each call uses `cwd` `/` and only `HOME`, a fixed `PATH`, and `LANG=C.UTF-8`. The default timeout is 5 minutes. `pack` waits 30 minutes. Output is capped at 2 MiB. A timed-out process is killed with `SIGKILL`.

`exec` runs as `1000:1000` unless `user` is set. `DEFAULT_MACHINE_SIZE` is 4 CPUs and 4096 MiB. `SMALL_MACHINE_SIZE`, used for image builds and credential probes, is 2 CPUs and 1536 MiB.

## State

`ABX_SMOLVM_STATE_DIR` must be absolute. When it is unset, state is under the account home.

|                  | Linux                                  | macOS                                                 |
| ---------------- | -------------------------------------- | ----------------------------------------------------- |
| Database         | `.local/share/smolvm/server/smolvm.db` | `Library/Application Support/smolvm/server/smolvm.db` |
| VM run directory | `.cache/smolvm/vms`                    | `Library/Caches/smolvm/vms`                           |

Linux state must be local ext4, including the database and its `-journal`, `-wal`, and `-shm` sidecars when those files exist.

## In the workspace

Depends on [`host-platform`](../host-platform/README.md). [`network`](../network/README.md) and [`images`](../images/README.md) build on this package. Tests use `@agent-box/smolvm/testing`.
