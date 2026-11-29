# Troubleshooting

Messages are quoted as `abx` prints them. When stderr is not a terminal each one starts with `abx: `.

## Diagnostic logs

Once the abx home is initialized, each invocation appends JSON lines to `$ABX_HOME/logs/YYYY-MM-DD.jsonl` (default `~/.abx/logs/`). To watch today's file while reproducing a problem, run this in another terminal.

```sh
tail -F "${ABX_HOME:-$HOME/.abx}/logs/$(date -u +%F).jsonl"
```

Follow records with the same `runId` to reconstruct one command. The `options` entry lists the flag names a run used, never their values.

- **A command hangs.** A `backend-start` entry is written before abx calls smolvm. Look for the last start without a matching `backend-finish` or `backend-failed` in that run. Both outcomes include the elapsed time in milliseconds. Guest exec results include the exit code, and machine status checks include the observed state.
- **A command fails.** The `failed` entry gives the CLI error code, exit status and available source locations. Check the preceding step and backend records for the operation, subprocess exit code or a recognized system error such as `ENOSPC`.
- **Setup looks incomplete.** `abx status` can succeed while reporting missing prerequisites. Its `readiness` entry lists missing required tools, the image condition and workspace kind. The backend probe outcome distinguishes an unavailable binary, an unreadable version, a version mismatch and invalid configuration.
- **A launch or credential refresh misbehaves.** `launch-request` identifies the agent or shell and terminal mode. `box-selected` records the box name, workspace kind and whether the box already exists. A `guest-launch` entry marks handoff. A one-shot command records its final status in `exit`. An interactive session replaces the host process at handoff. For detached credential renewal, match `renewal-worker` entries by `boxId` across the launching command and the worker’s own run.

Files are private to the host user. The log stores host metadata and step labels, which can include box names. Raw arguments, environment values, subprocess output and free-form error messages stay out of the log. The terminal shows the full diagnostic. abx keeps today’s UTC log and the previous six dates, pruning older files when it next writes. If the home has yet to be initialized or cannot be used safely, the terminal is the available source of diagnostics.

## Error codes

With `--json`, or `ABX_JSON=1`, a failure ends stderr with `{"error": {"code", "message", "hint", "retryable"}}`; see [reference.md](reference.md#error-codes) for the full table. This section is keyed by `code`. In a one-shot `run` or `shell` every code exits 125.

**`usage`** An unknown command, option or argument, a bad value, or conflicting flags such as `--create` with `--no-create`, or `--json` on `diff` without `--stat`. Run `abx help <command>`. Exit 2, or 125 in a one-shot launch.

**`no-box`** The box does not exist in this scope, or the scope has none. Boxes belong to a Git repository or to the exact scratch directory. Check `abx ls`, run from the owning directory or pass `-C DIR`, and find it elsewhere with `abx ls --all` and `abx workspace ls`. `run` and `shell` report it instead of creating a box when you pass `--no-create` or set `ABX_JSON=1`; pass `--create` to create it. `rm` and `stop` succeed for a missing box with `--if-exists`.

**`ambiguous-box`** No box was named and the scope has several (`Choose a box: a, b.`). Pass one.

**`box-exists`** The new-box dialog in `abx tui` named a box that already exists. Choose another name or open the existing box.

**`box-running`** `rm` refuses a running box. `abx stop <box>` first, or `abx rm <box> --force`.

**`box-busy`** Either the box has active guest processes (`abx stop <box> --force` stops it anyway; unflushed writes can be lost), or its shared guest login profile is held by another box. In the second case `abx ls --all` shows the holder; stop it first.

**`box-incomplete`** Creating the box did not finish. Run the `abx shell <box>` command the message names to retry it.

**`unlanded-commits`** `rm` found guest commits that were never landed. Review with `abx diff <box>` and `abx land <box>`, or delete them with `abx rm <box> --force`. If the check itself failed, the code is the cause's and the hint gives `--force`.

**`machine-missing`** The VM behind the box is gone. Check `ABX_SMOLVM_STATE_DIR`, or use `abx rm <box> --force` to archive the box's host state. If the box still holds a shared guest login profile, restore its smolvm state and run `abx stop <box>` to return the profile before removing the box.

**`fixed-option`** The box already exists and a creation option (`--net`, `--allow`, `--agents`, `--access`, `--auth-profile`) differs from its recorded value, or names an agent it does not grant. Network, granted agents and credential access are fixed when a box is created. `abx ls <box> --json` shows the recorded values. Omit the option, repeat the recorded value, or create a box with another name.

**`agent-not-in-image`** The installed image does not contain the agent. Run `abx image build` listing every agent you use. Existing boxes keep their image.

**`not-git`** `diff` and `land` need a Git box. Run them from the Git checkout that owns the box, without `--no-git`. Scratch boxes have no history to review.

**`needs-terminal`** The command prompts or attaches a terminal: `abx wizard`, `abx auth login`, an interactive shell, or `auth set` without `--from`. Run it from a terminal. For a shell or agent, give a command after `--`, which runs one-shot.

**`workspace-refused`** `abx` will not use that folder as a workspace; see the entry under Workspaces.

**`workspace-conflict`** The folder's workspace marker, or its recorded owner, conflicts with another checkout, or `workspace link` or `new` refused. See the Workspaces entries; `--force` overrides some refusals.

**`layout-mismatch`** `ABX_HOME` is not a layout 2 home. See The abx home.

**`policy-mismatch`** The VM no longer matches the network or mount policy `abx` recorded, so it will not sync or run it normally. `abx stop <box> --force` stops it. To change the policy, remove the box and create another.

**`lock-busy`** Another `abx` command holds the lock; locks never wait. This is the only retryable code. Retry after a short pause.

**`host-unsupported`** Host policy refused the command (exits 125 on Linux). Run `abx status --json` to see the host architecture, support level and warning. Linux operations require an unprivileged account on an x86_64 or arm64 host. Root, an unknown effective UID, and other Linux architectures can run only `help`, `--version`/`-V`, `--agent-mode`, and `status`. See [Linux host issues](#linux-host-issues).

**`host-dependency-missing`** A command needs a missing, wrong-version, or untrusted host dependency (including missing or wrong-version `smolvm` and inaccessible `/dev/kvm`). Run `abx status` for the failing dependency's path, unsafe-path detail, and distro-specific installation hint from `/etc/os-release`. `abx` checks prerequisites read-only before creating box or engine state and leaves installation to you. See [Linux host issues](#linux-host-issues) and [smolvm](#smolvm).

**`backend-unsupported`** abx could not open the configured backend. Check that `ABX_SMOLVM_STATE_DIR`, when set, is an absolute path.

**`backend-failed`** smolvm failed while carrying out a request, or could not be started. The message describes the failure. Buffered smolvm calls normally have a 5-minute host deadline. Each agent installation during an image build has a 10-minute host deadline. Check smolvm and `ABX_SMOLVM_STATE_DIR`, then retry.

**`image-missing`**, **`image-invalid`**, **`image-changed`** No image, a damaged one, or one that changed on disk. `abx image build`, and `abx image build --rebuild` for the other two. See Image.

**`review-stale`**, **`landing-mode-mismatch`** The guest branch, your branch or the landing mode moved since the review, or the review was for another mode. Run `abx diff` with the same mode you will land with, then `abx land`.

**`dirty-worktree`**, **`worktree-conflict`** The checkout has tracked or staged changes, or the landed files overlap local paths. Commit or stash, or move the paths, then land again.

**`executable-paths-unconfirmed`** The change touches host or CI executable paths. Read the listed paths, then repeat with `abx land <box> --allow-executable`.

**`auth-unavailable`**, **`invalid-access`** The selected agent authentication cannot be used, or `--access` is not `masked`, `global` or `local`. See Credentials. `abx auth status <agent>` shows what is configured.

**`internal`** An unclassified failure. The message is all `abx` knows. Most are one of the messages below.

## Linux host issues

**`abx refuses to operate as root on Linux. Run it as an unprivileged user.`** (or `abx could not determine the effective user ID on Linux.`) (`host-unsupported`, exit 125) `abx` never runs VM commands as root or with an unknown effective UID. Switch to a regular account. As root, `status` reports `smolvm: missing: not probed as root`.

**`/dev/kvm owner=... group=... mode=... is inaccessible`** (or `is not a character device`) (`host-dependency-missing`) Hardware virtualization or `/dev/kvm` read/write access is missing. Load the KVM kernel module and enable virtualization in BIOS/VM settings. If `/dev/kvm` exists and is `0660` owned by group `kvm`, run `sudo usermod -aG kvm "$USER"` and start a new login session. Desktop seat grants (`uaccess`) do not apply over SSH. You can still run `abx status` without `/dev/kvm`; VM commands fail with `host-dependency-missing` before creating box or engine state.

**Missing `sqlite3`, Git < 2.39, or coreutils** (`host-dependency-missing`) `abx status` inspects `/etc/os-release` and prints the distro command (`apt`, `dnf`, or `zypper`):

- `sqlite3` (`/usr/bin/sqlite3`, required on every VM open and for OpenCode host login): `sudo apt install sqlite3`, `sudo dnf install sqlite`, or `sudo zypper install sqlite3`.
- `git` (`/usr/bin/git` ≥ 2.39 for `symbolic-ref --no-recurse`): install or upgrade the system `git` package.
- Coreutils (`/usr/bin/timeout`, `/usr/bin/mkfifo`, `/bin/sleep`, `/bin/rm`, `/usr/bin/sha256sum`): install `coreutils`.
- Optional tools: `e2fsprogs` for `mkfs.ext4`, `ncurses-bin` / `ncurses` / `ncurses-utils` for `infocmp`, `pass` / `password-store` for `pass`, `libsecret-tools` / `libsecret` for `secret-tool`.

**`Unsafe or incomplete smolvm installation: <path> (...)`** (`host-dependency-missing`, marked `unsafe` in `abx status`) Before running even `smolvm --version`, `abx` validates the launcher and the entire install tree: the launcher must be named `smolvm` under `~/.local/bin`, `/usr/local/bin`, `~/.smolvm`, or `/opt/smolvm`, resolving to the unmodified smolvm 1.37.0 wrapper (exact SHA-256) under `~/.smolvm` or `/opt/smolvm`, with valid `smolvm-bin` ELF, `libkrun`/`libkrunfw`, `agent-rootfs`, no foreign owners or unauthorized writers, and trusted `/usr/bin/{env,bash,readlink}`. Repair the named path or reinstall from the verified release tarball ([SHA-256s](reference.md#host-requirements)) into `~/.smolvm` (mode `0700`) and link `~/.local/bin/smolvm`.

**`Unsafe executable path: <path> (...)` or `Unsafe Linux host-login installation: <path>`** `abx` enforces per-consumer trust roots on Linux:

- **Fixed system tools** (`sqlite3`, `git`, coreutils, `infocmp`, `mkfs.ext4`, etc.): root-owned under `/usr` (allowing merged-`/usr` `/bin` and `/sbin` symlinks, including Ubuntu 26.04 uutils under `/usr/lib/cargo/bin/coreutils`).
- **Secret provider tools** (`pass`, `gopass`, `sops`, `op`, `secret-tool`, `systemd-creds`, `gdbus`): trusted only under `/usr/bin`, `/bin`, and `/usr/local` (never `~/.local`; `/etc/alternatives/awk` is additionally allowed only for `/usr/bin/awk`).
- **Host-login clients and helpers** (`codex`, `pi`, `opencode`): clients are trusted under `/usr`, `/bin`, `~/.local`, and client-declared roots under home (Pi `~/.pi`); their system helpers (`node`, `sqlite3`) are trusted only under `/usr` and `/bin` (never `~/.local`).
- **Engine (`smolvm`):** launchers under `~/.local/bin`, `/usr/local/bin`, `~/.smolvm`, or `/opt/smolvm`, resolving to the verified release wrapper under `~/.smolvm` or `/opt/smolvm`.
- **Ownership and permissions.** These paths must be owned by `root` or your account, which `abx` resolves via libc NSS `getpwuid_r`. `abx` refuses components with group or other write bits, even when the group is private to your account. The group write bit can also reflect a POSIX ACL mask. Remove the write bits from the reported component with `chmod go-w <path>` and use `umask 022` when creating state or installing tools. If a parent directory has a default ACL, check the resulting permissions after installation.
- **Version managers refused:** Installations under `nvm`, `asdf`, `nodenv`, `volta`, `fnm`, `mise`, or `n/versions` are rejected for host-managed logins. Install the pinned client in a trusted system directory or `~/.local`.

**Ubuntu 26.04.** Its Rust coreutils (`/usr/lib/cargo/bin/coreutils`) and default AppArmor and unprivileged-userns restrictions need no changes.

**`State at <path> requires local ext4. Found <type> at <dir>.`** Both `ABX_HOME` and the effective smolvm state root (`ABX_SMOLVM_STATE_DIR` or your account home) require local `ext4`. `btrfs`, `XFS`, `NFS`, `CIFS`, `FUSE`, `overlay`, and `tmpfs` are refused. Point `ABX_HOME` and `ABX_SMOLVM_STATE_DIR` at directories on a local `ext4` mount.

**`<dir> must be a directory owned by you or root and safe from other writers.`** On Linux, `abx` checks every path component of `ABX_HOME` and the smolvm state root. It requires root or account ownership and rejects the group and other write bits, including for private groups. A root-owned sticky directory such as `/tmp` may be an ancestor of a protected state directory. A linked ancestor, such as `/home` → `/data/home`, is followed when you or root own the link and its target passes the same checks. The state directory itself must be a real directory. Related refusals include `<dir> is a link that must be owned by you or root.` and `<dir> is a link whose target cannot be resolved.` Fix the named directory's owner or mode, for example with `chmod go-w <dir>`, or replace the link.

**`abx: Git scratch is on tmpfs. Bundles use memory. Set TMPDIR to a disk-backed directory to avoid this.`** Your `TMPDIR` (or `/tmp`) is mounted as `tmpfs`. Set `TMPDIR` to a directory on disk so Git bundle transfers do not consume RAM.

**`version 'GLIBC_2.xx' not found` or `musl` Linux.** Linux `abx` binaries follow the glibc version of the host that built them. GitHub Releases ship one glibc artifact per architecture (`linux-x86_64-gnu` and `linux-arm64-gnu`), built on Ubuntu 24.04 runners (glibc 2.39), so release binaries require glibc ≥ 2.39 (each release lists the exact measured `GLIBC_*` minimum). On a host with an older glibc, build from source on that host (`pnpm install --frozen-lockfile && make` with `clang`; the native `_Fork` renewal helper requires at least `GLIBC_2.34`). `musl` distributions (such as Alpine) are out of scope.

**`An unlocked desktop Secret Service is unavailable. Use --from pass://store/entry or --from sops:///path/to/secrets.enc.json#key.`** A headless Linux host has no unlocked Secret Service to store a prompted key. Pass a reference with `--from`; see [Secrets from the host](authentication.md#secrets-from-the-host).

**`The systemd-creds provider requires a version supporting --user.`** Debian 12 (systemd 252) and other releases without `systemd-creds --user` cannot use `systemd-creds://`. Use `pass://`, `sops://` or `op://`.

## smolvm

**`Could not find smolvm. Set ABX_SMOLVM to its absolute path.`** `abx` does not search `PATH`. When `ABX_SMOLVM` is set, `abx` uses that path exclusively with no fallback to default locations (on Linux it must still pass the installation checks above). When `ABX_SMOLVM` is unset, macOS checks `~/.local/bin/smolvm`, `/opt/homebrew/bin/smolvm`, and `/usr/local/bin/smolvm`, and Linux checks `~/.local/bin/smolvm`, `/usr/local/bin/smolvm`, and `/opt/smolvm/smolvm`. Install smolvm 1.37.0 at one of those supported locations or set `ABX_SMOLVM` to its absolute path.

**`Expected smolvm 1.37.0. Found ...`** Only smolvm 1.37.0 is accepted. Install that version.

**`ABX_SMOLVM must be an absolute executable path.`** (also `ABX_HOME must be an absolute path.` and the same for `ABX_SMOLVM_STATE_DIR`) Use an absolute path. `abx help`, `abx auth status` and parse errors work without smolvm.

## The abx home

**`<path> is not an abx layout 2 home. Point ABX_HOME elsewhere or remove it.`** The directory has files but no `layout.json` with `{"layout": 2}`, or has another layout. `abx` never migrates an older home such as `~/.agent-box`. Point `ABX_HOME` at a new or empty directory, or remove the old one.

**`Created a new abx home. State from an older release in ... is ignored and can be deleted. Its smolvm machines named abx-* remain until deleted with smolvm.`** Printed once, when the default home `~/.abx` is created and `~/.agent-box` or `~/.config/agent-box` exists. The old boxes, logins and `config.toml` are not imported. Set up authentication again with `abx auth set`, and delete the old directories and any old `abx-*` machines when you no longer need them.

**`<path> must be a directory owned by you with no access for other users.`** The home is a symlink, belongs to someone else or is open to other users. Use a real private directory (mode 0700).

## Workspaces

**`abx does not use <dir> as a workspace. cd into a project folder or pass -C DIR.`** `abx` will not use `$HOME` as a scratch workspace, and will not use any folder inside `ABX_HOME` as a workspace. Run it from a project folder or pass `-C DIR`. A Git checkout rooted at `$HOME` is allowed.

**`<dir> has the same workspace marker as <other>, so it looks like a copy, and its boxes stay with <other>.`** The folder was copied with its `.git/abx/workspace.json` or `.abx/workspace.json`, and the original still exists. Run `abx workspace new` in the copy to give it its own workspace. Run `abx workspace link --force` to move the original's workspace and boxes to this folder instead.

**A moved or renamed folder shows no boxes.** Boxes follow the marker, not the path, so a moved folder keeps them. If the marker did not come along (a fresh clone, a deleted `.git/abx/` or `.abx/`), find the workspace with `abx workspace ls` and attach the folder with `abx workspace link <name | id | path>`. A scratch workspace needs `--no-git`. `link` refuses when a live box starts from a commit the repository does not have; link from the repository the boxes came from, or fetch that commit.

**`<path> is not a valid abx workspace marker. Remove it to give this folder a new workspace.`** The marker is not exactly `{"id": "<uuid>"}`, is a symlink, or is owned by someone else or writable by others. A marker in a downloaded folder is untrusted. Remove it, or replace the folder's workspace with `abx workspace link`.

**`<dir> has a missing or invalid workspace.json. It was preserved; repair or remove it.`** A directory under `$ABX_HOME/workspaces` has boxes but no readable record. `abx` leaves it alone so it cannot create a second workspace for the same id. Restore its `workspace.json` or move the directory away.

## Image

**`No offline base template is installed.`** Run `abx image build`. `abx status` and `abx image` show whether an image is installed. The build needs network access to download the agents, and takes several minutes. Without a terminal it prints one `abx: <step>` line per step.

**`The offline template digest changed.`** or an invalid template. Run `abx image build --rebuild`.

Boxes keep the template they were created from. A new image affects only boxes created after it. To pick up new agent versions, build an image and create a new box.

## Finding a box

**`This repository has no managed boxes.`**, **`No managed box has that name in this repository.`** or **`Choose a box: a, b.`** Boxes belong to a workspace: a Git repository or, for scratch boxes, the exact directory they were created in. Pass the box name, run from the owning directory, use `-C DIR`, or find it with `abx ls --all` and `abx workspace ls`.

A Git box needs a checkout with at least one commit. Without one, use `--no-git`.

**A script created a box it should not have.** Without a box name, a launch creates one when the scope has none. Name the box and pass `--no-create`, or set `ABX_JSON=1`. See [agents.md](agents.md).

## Starting and stopping

**`Box X has active guest processes. Use abx stop X --force to stop it.`** Exit what runs in the box, or stop it anyway with `--force`. Unflushed guest writes can be lost.

**`Box X has unverified network or host attachments. Use abx stop X --force to force-stop it without syncing.`** The machine's settings no longer match what `abx` recorded, so `abx` will not sync or run it normally. `--force` stops it after checking its identity.

**`Could not lock "..." (errno N). Retry when the lock is free.`** (`lock-busy`) Another `abx` command holds the box. Wait for it, then retry.

**Detaching.** Ctrl-\\ detaches from an interactive session. Run the same command to reattach.

## Network

A box cannot reach a host. Check `abx net <box>`. The policy was fixed at creation. Cursor and Antigravity boxes start with networking off until a login is chosen. See [network.md](network.md). To change hosts, remove the box (`abx rm <box>`) and create another with `--allow HOST`.

## Review and landing

**Review is stale.** `land` asks you to run `abx diff` again. Do that with the same mode you will land with.

**`The destination has tracked or staged changes. Save them before landing.`** Commit or stash your changes, then land.

**`The candidate overlaps existing worktree paths. Move them before landing.`** A path the guest added already exists in your worktree. Move it, then land.

**`Review these host or CI executable paths, then rerun abx land with --allow-executable:`** See [git-workflow.md](git-workflow.md#execution-sensitive-paths).

## Removing boxes

`abx stop` keeps the disk. `abx rm <box>` deletes the machine and archives the box directory, with its transcripts, under `$ABX_HOME/workspaces/<name>-<id8>/archive/`.

**`Box X has guest commits that were never landed.`** Review with `abx diff X` and land with `abx land X`, or delete them with `abx rm X --force`.

**`Box X is running.`** Stop it first, or use `abx rm X --force`.

**`Machine ... of box X is missing`.** The smolvm machine is gone. Check `ABX_SMOLVM_STATE_DIR`, or use `abx rm X --force` to archive the box. If the box still holds a shared guest login profile, restore its smolvm state and run `abx stop X` first. If an archived box's machine reappears later, it has no transcript directory and must be deleted with smolvm.

## Credentials

**`<agent> authentication is unavailable.`** A masked credential is released only after `abx auth verify <agent>` passes for the active image on this host. Rebuilding the image or moving `$ABX_HOME` to another host needs a new verification. See [authentication.md](authentication.md#secrets-from-the-host).

**Login is stuck after an interrupted stop.** A shared guest profile stays with its owning box. Run `abx stop <owner>` again. `abx ls --all` shows the owner.

**`codex openai/device is available with more than one access route. Choose --access masked|global|local.`** Add `--access masked`, `--access global` or `--access local`, or select an existing host profile with `--profile NAME`. See [authentication.md](authentication.md).

**`Install codex 0.172.0 for host authentication.`** (or `pi`, `opencode`) The host's native CLI must live in a trusted install directory and print exactly the version the adapter pins. Install that version. On Linux, see [Linux host issues](#linux-host-issues) for trusted roots, permissions, and version-manager refusals.
