# Architecture

`abx` is one native executable built from `apps/cli` and fourteen workspace packages. For the user's view see [reference.md](reference.md).

## Packages

```text
host-platform (no workspace dependencies)
guest         (no workspace dependencies)
smolvm        -> host-platform
network       -> smolvm
agent-api     -> guest
agent-claude, agent-codex, agent-opencode
              -> agent-api, guest
agent-pi, agent-agy, agent-cursor
              -> agent-api
auth          -> agent-api, host-platform, network
git           -> host-platform
images        -> agent-api, guest, host-platform, network, smolvm
apps/cli      -> every package above
```

Packages never import `apps/cli`. They also never print `abx` command names: they throw errors with a `code` (`GitError`, `ImageError`, `AuthError`), and `apps/cli/src/output/errors.ts` adds the CLI's advice and passes those codes into the JSON error envelope next to the CLI's own. Each package with user-facing or internal APIs has a README: [smolvm](../packages/smolvm/README.md), [network](../packages/network/README.md), [agent-api](../packages/agent-api/README.md), [auth](../packages/auth/README.md), [git](../packages/git/README.md), [images](../packages/images/README.md), and the adapters it lists.

## Platform layer

Cross-platform host policy, trust and layout live in these places:

- **`packages/host-platform`** detects the host target (`darwin`/`linux`, `arm64`/`x64` mapped to guest `arm64`/`amd64`), enforces the Linux unprivileged-user requirement, resolves the account through libc NSS, and owns Linux trust checks for executables (system tools, secret providers, host-login clients, smolvm) and state directories (local `ext4`, no group or other writers). The trust roots are listed in [its README](../packages/host-platform/README.md) and [troubleshooting.md](troubleshooting.md#linux-host-issues).
- **`packages/smolvm/src/host-layout.ts` and `linux-install.ts`** map per-OS engine paths (`<state>/.local/share/smolvm/server/smolvm.db` and `<state>/.cache/smolvm/vms/` on Linux vs `Library/Application Support` and `Library/Caches` on macOS), scrub child `PATH` and `LANG=C.UTF-8`, and verify the Linux smolvm 1.37.0 wrapper SHA-256, `smolvm-bin` ELF, `libkrun`/`libkrunfw`, `agent-rootfs`, and `/usr/bin/{env,bash,readlink}` before executing even `--version`.
- **`apps/cli/src/platform`** enforces per-command prerequisites (`command-requirements.ts`), inspects `/dev/kvm` and its `kvm` group (`kvm.ts`), builds `/etc/os-release` install hints (`install-hints.ts`), and locates trusted host-login binaries (`host-login.ts`).
- **`packages/git`** supports Git 2.39 and later. It falls back when `show-ref --exists` is absent and resets conversion attributes inside the private staging repository for Git versions that ignore `GIT_ATTR_SOURCE`.

## CLI layout

`apps/cli/src` has three layers and a few shared leaves. Imports go from the top down:

```text
commands/   parse options, call into boxes/, print results
boxes/      box lifecycle: state, creation plan, launch, stop, removal, landing, credentials/
auth/       config file, host logins, credential verification
```

`platform/` (host policy, KVM and tool probes, install hints, trusted host-login lookup), `sessions/` (terminal handoff, terminfo, dtach sessions), `status/` (the readiness behind `abx status` and the wizard) and `output/` (styling, step progress, the JSON error envelope and its codes in `cli-error.ts`) sit beside them. `boxes/` uses `sessions/` and `auth/`. Nothing in `boxes/` imports `commands/`, nothing in `auth/` imports `boxes/` or `commands/`, and nothing in `sessions/` imports `boxes/`, `auth/` or `commands/`. `workspaces/` (marker, registry, link) uses `boxes/`. `agents.ts`, `guest.ts`, `home.ts`, `lock.ts`, `policy.ts` and `private-files.ts` are leaves any layer may import; they depend only on `output/`.

Each command is a `Command` value in its own file under `commands/`: name, usage, options, notes, examples and a `run` function. `commands/registry.ts` lists them. The same list produces `abx help`, `abx help --json` and the dispatcher, so a command that is not in the registry does not exist. `commands/flags.ts` is the single option parser; it produces the usage errors and the exit status 2.

`native-main.ts` and `main.ts` declare the C functions from `native/` and pass them to `runCli` as services (process replacement, file locks, `close_range` descriptor hygiene, Linux NSS account lookup via `getpwuid_r`, `/proc/self/exe` renewal worker spawning via `_Fork`, the wizard/TUI terminal, and progress rendering). Help and parsing never open smolvm, so they work before it is installed.

## The life of a box

1. **Plan.** `planBox` reads the template, the agents requested (the launched agent plus `--agents`), the saved auth selections from `$ABX_HOME/config.toml`, and `--access`/`--auth-profile`. It selects credential bindings, collects the allowed hosts, and builds the network policy. The result is a `Box` record. See [network.md](network.md) for how the policy follows.
2. **Create.** The box directory and its `transcripts/` are created, then `box.json` is written with `ready: false`, then `smolvm.create` makes the machine from the template with the policy, bindings and labels (`agent-box.workspace`, `agent-box.box`). The machine is created with a read-write share of `transcripts/`, the only directory it mounts. On Linux, `packages/smolvm/src/machine-spec.ts` passes `--volume <host>:/abx/transcripts:uid=1000,gid=1000` so the guest `agent` user (uid 1000) can write the share even when the host user's UID differs, while host files remain owned by the host user (`0700` dir, `0600` files; smolvm may add an ACL). `abx` checks that `/work` is empty, and for a Git box the base bundle is imported and the branch `agent/<box>` is created. Last, the `agent-box.ready` label is set and `box.json` is rewritten with `ready: true`. An interrupted creation is resumed on the next launch instead of left half-made.
3. **Open.** Every launch inspects the machine (via `smolvm status`, SQLite `smolvm.db`, and `agent.config.json`) and compares its labels, network settings, credential bindings, and mounts with `box.json` (`verifyNetwork`) before it runs anything. On Linux, `verifyNetwork` requires exact `mount_owners` / `recorded_ownership` / `owner` evidence matching `uid=1000,gid=1000` (macOS rejects those fields) and requires `transcripts/` at mode `0700`. A mismatch stops the launch with `policy-mismatch`.
4. **Launch.** Credentials are resolved on the host just before the VM starts, and a guest login profile is checked out if the box uses one. `sessions/` prepares terminfo (falling back to system terminfo on Linux) and a named `dtach` session in the guest, and then runs `smolvm machine exec`. An interactive launch replaces the `abx` process with it, so the terminal belongs to the guest command and its exit status is the exit status of `abx`. A one-shot launch (a guest command after `--`, `--no-tty`, or no terminal) instead spawns it and waits, forwarding SIGTERM and SIGHUP, so `abx` can report its own failures with the distinct exit status 125. Detached sessions keep running in the VM.
5. **Renew.** A box with a renewable host login (or a masked `pass://` binding on Linux) gets a detached `abx` worker on the host (spawned via `/proc/self/exe` on Linux) that refreshes the credential in the machine and records delivery observations for `abx auth status --box NAME`. On Linux, if the provider is lost or host authority expires, the worker stops the box.
6. **Stop.** `stop` checks for active guest processes and verifies the policy, returns any checked-out guest profile, and stops the machine. `--force` skips the process check and force-stops a box whose policy cannot be verified.
7. **Land.** `diff` and `land` run on the host against the staging repository. See [git-workflow.md](git-workflow.md).
8. **Remove.** `rm` deletes the machine and the staging repository, then moves the box directory to the workspace's `archive/` in one rename, in that order, so an interrupted removal can be retried.

## State and locks

All host state is under `$ABX_HOME` (`~/.abx`), and the tree, with every lock file, is in [reference.md](reference.md#files-on-the-host). `home.ts` owns the layout: `openHome` creates the home and writes `layout.json`, `checkHome` is the read-only check that creates nothing, and both refuse a home of another layout before anything else is read. On Linux, both `ABX_HOME` and the effective smolvm state root must live on local `ext4`. `config.toml` is the only human-edited file and the only TOML. `abx` writes the rest as JSON.

A workspace is a Git repository or a scratch folder. Its id is a UUID in a marker file in the folder (`<git common dir>/abx/workspace.json` or `<folder>/.abx/workspace.json`), read and written by `workspaces/marker.ts`. `workspaces/registry.ts` keeps one directory per workspace, `workspaces/<name>-<id8>/`, with a `workspace.json` that records the id, kind, name, folder and last use, and finds it by id, never by parsing the directory name. Resolving a workspace refreshes the recorded name and folder when the folder moved. When the recorded folder still exists with the same marker, the current one is a copy and gets a warning instead. `workspaces/link.ts` implements `abx workspace link` and `new`. A box is a directory under `boxes/<name>-<id8>/` with `box.json`, `staging.git/` and `transcripts/`. It is live while `box.json` is there. `rm` moves the directory to `archive/`.

`transcripts/` is the only directory a machine mounts. Its path is stored in `box.json` and must equal `transcripts/` under the canonical path of the box's own directory, so an edited record cannot mount another host directory. On open and reopen it must be owned by the host user with mode `0700`. The guest controls what is inside it (including real host symlinks on Linux), so the host never creates, writes or follows anything below it.

Locks are `flock` descriptors taken through the C layer (`acquireFileLock`) and wrapped by `withLock` in `lock.ts`. On Linux, lock files must be regular files owned by the user with mode `0600`, and a companion mode-`0600` `<lock>.guard` file is held while active to enforce exclusivity on replacement. Most live under `locks/` in the home: the user config, workspace registry writes, the image build, one per template for credential-bound starts and one per verification receipt, one per host login profile, one per guest login profile, one per box, and one per box renewal worker. Two locks guard files in the user's folders and so stay outside the home, because they must hold across different `ABX_HOME`s: the marker lock next to each marker, and `<git common dir>/abx/land.lock`, which serializes landing into one repository. Workspace linking holds the marker lock through the registry update and any marker rollback. If an operation needs both locks, it takes the marker lock first. Both are acquired outside the box lock. Lock files are left in place when a box is removed. Files that hold credentials or state are read and written through `private-files.ts`, which refuses symlinks, wrong owners and loose modes.

## Image build

`abx image build` calls `buildImage` in `packages/images`, selecting the guest recipe matching the host architecture (`x86_64` -> `amd64`, `arm64` -> `arm64`).

1. Take the build lock, which `abx image build` passes in as `withBuildLock` and keeps at `locks/images/build.lock`; `packages/images` does not choose where it lives. Unless `--rebuild` was passed, return the current template if it matches the host guest architecture, agent selection, and `artifactDigest` (metadata v2).
2. Create a disposable builder machine (`agent-box.image-build` label, restricted to build hosts, zero mounts or credential bindings). Before running any guest command, and after every state or network transition, `verifyImageMachine` verifies the running or stopped builder with `verifyNetwork` (checking ownership label, expected state, network policy, zero bindings, zero mounts, and no extra ports). Any mismatch throws `policy-mismatch` and deletes the builder without running further commands.
3. Prepare the base OS, install `@agent-box/guest` helpers (`/usr/local/libexec/abx-guest` and `/usr/local/libexec/abx-session`), and install each selected agent from pinned versions and digests.
4. Seal the builder: stop it, verify it, run `reset-allow-list` (verify stopped), run `no-net` (verify offline), start it offline and verify it before clearing package caches, then stop and verify offline again.
5. Pack the builder into a template and restore it twice as offline clones (verifying each clone's policy before guest commands). Each clone must report the expected guest architecture, guest user, disk, network, helper digests, and agent versions. The first clone writes a marker file; the second must not see it.
6. Publish the template as `images/template-<id>/base.smolmachine`, read-only, and write metadata v2 (`guestArch`, `artifactDigest`, pack SHA-256 `digest`) to `current.json`. Remove the builder and clones.

Every launch reads the template through `readImage`, which checks the guest architecture and hashes the pack (`sha256sum` on Linux, `shasum` on macOS) again. A template contains no credentials and is not reused across architectures, pins, or modified bytes.

## Auth verification

`abx auth verify <agent>` starts a short-lived box from the active template with the real binding, asks the agent for one bounded model turn (the adapter's `probe`, or the dedicated Claude check), and writes a versioned receipt (`abx-provider-v3`), `auth-<hash>.verified`, in the template's directory. The receipt binds a hash derived from the local machine identity, host OS, CPU architecture, smolvm implementation and version, network backend (`virtio-net`), template ID, image pack digest, and the policy fingerprint (agent and pinned version, provider, mode, credential binding, hosts, guest arguments and setup, and probe). It uses the platform UUID on macOS and `/etc/machine-id` on Linux. A missing identity leaves masked credentials unverified. Copying `$ABX_HOME` to another host leaves agents unverified until verified there. `abx auth status` and credential selection (`selectCredentialBindings` takes an `admits` function) read these receipts to decide whether a masked credential may be released. The verification code is in `apps/cli/src/auth/verification/`.
