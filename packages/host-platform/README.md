# @agent-box/host-platform

Host identity, executable trust, and Linux state checks. Callers use this instead of reading `process.platform`, searching `PATH`, or trusting a path they were given.

Nothing here starts a VM or runs Git. It answers three questions the rest of the workspace asks before it does either: is this host allowed to run, is this executable the one we think it is, and is this state directory still a private ext4 tree?

On macOS the executable and state checks are mostly no-ops. The host gate still applies: only Apple Silicon is accepted. On Linux every check below is enforced.

## Which hosts may run

`detectHostTarget()` reads the OS and CPU at call time. It accepts the Node names (`darwin`, `linux`, `arm64`, `x64`) and the kernel and OCI names (`aarch64`, `x86_64`, `amd64`). Anything else is `other`. `guestArch` is the image spelling: `arm64` stays `arm64`, and `x64` becomes `amd64`.

`hostStatus(target, euid)` is the gate. It does not open files, look up an account, or probe smolvm.

- Linux is `supported` only when the effective UID is a safe integer greater than 0 and the CPU is arm64 or x86_64. UID 0 is refused. A missing or non-integer UID is refused, because an unknown account cannot own state or be the only writer of an executable.
- macOS is `supported` only on arm64.
- Every other combination is `refuse`, with a warning string the CLI prints as-is.

`isUnprivileged` is the UID half of that gate. `hostSupportLabel` turns the status value `refuse` into the word `refused` for display and leaves `supported` unchanged.

`releaseArchitecture` is the spelling used in a smolvm release archive: `x64` becomes `x86_64`, and `arm64` stays `arm64`. `SUPPORTED_VERSION` is the only accepted engine version, `smolvm 1.37.0`. `SMOLVM_SHA256` is the digest of that version's Linux tarball, one entry for `arm64` and one for `x86_64`. Callers compare a download against the entry for `releaseArchitecture(target)` and reject every other version.

## Who the process is

`currentAccount()` returns the uid, gid, username, and home used as trust roots. It does not trust `$HOME` or the child environment.

On Linux it looks the effective UID up in the account database. Before the native binary is running, that is `/usr/bin/getent passwd <uid>` with an empty environment and cwd `/`. `enableCompiledNss()` switches the same lookup to `/proc/self/exe _nss passwd <uid>`, which is how the compiled CLI uses its own libc NSS entry point. The record must be one line, seven colon-separated fields, and the UID field must be the UID that was asked for. The home must be absolute and already normalized. If that home is a symlink and `realpath` succeeds, the resolved path is what later checks use as `~`, so `~/.local` matches the path a link-following walk actually reaches. A home that does not exist is kept as recorded. A failed or malformed lookup throws.

On macOS, `currentAccount()` is `os.userInfo()`.

`isAccountId` accepts an integer from 0 through `2**32 - 2`. The all-ones value is the POSIX sentinel and is rejected.

## Which executables may run

No function in this package searches `PATH`. The caller names one absolute directory and one command. `resolveTrustedExecutable(lookup, name)` walks that path the way the kernel would, including `..` inside a symlink, and returns the canonical file. A symlink loop stops at 40 links. The command name has to be a single path segment: letters, digits, `.`, `_`, `+`, and `-`.

The walk checks every component, not only the leaf.

- The component must be owned by root or the calling UID. A symlink is judged by its own owner, because its mode bits do not control traversal. Its target is walked separately.
- Group or other write permission fails the check. On Linux the group-write bit is also the POSIX ACL mask, so a named-user ACL cannot sneak in write access. `hasOtherWriters` is that bit test.
- The leaf must be a regular file with at least one execute bit, and `access` must confirm the calling account can execute it. Ancestors must be directories.
- The resolved parent must sit inside an installation root approved for that policy. A path that merely passes through a root on the way somewhere else is refused.

There are three policies.

| Policy | Accepted launchers | Roots the walk may stay inside |
| --- | --- | --- |
| `engine` | `smolvm` in `~/.local/bin`, `/usr/local/bin`, `~/.smolvm`, or `/opt/smolvm`. On macOS, also `/opt/homebrew/bin`. | Those directories, plus `/opt/homebrew` on macOS. |
| `provider` | A command in `/usr/bin`, `/bin`, `/usr/local/bin`, or, on macOS, `/opt/homebrew/bin`. | `/usr/bin`, `/bin`, `/usr/local`, and `/opt/homebrew` on macOS. |
| `host-login` | A command in `/usr/bin`, `/bin`, `/usr/local/bin`, or Homebrew's `bin`. The client binary itself may also live in `~/.local/bin`, and on macOS in `~/Library/pnpm/bin`. | `/usr`, `/bin`, Homebrew on macOS, and the user roots above when the name is the client. `pi` may add `~/.pi` when the caller declares that root. |

macOS host-login clients under `/opt/homebrew/` may be group-writable, but only by the admin group (gid 80) and only when others cannot write. That exception does not apply to providers, to the engine, or to Linux.

`systemToolPath` is the shorter check for a launcher `abx` and the pinned smolvm wrapper already name in full. On Linux the path must be one of the fixed tools (`/usr/bin/git`, `/usr/bin/sqlite3`, `/usr/bin/getent`, `/usr/bin/bash`, `/usr/bin/env`, `/usr/bin/readlink`, `/usr/bin/timeout`, `/usr/bin/mkfifo`, `/usr/bin/sha256sum`, `/usr/bin/sleep`, `/bin/sleep`, `/usr/bin/rm`, `/bin/rm`, `/bin/sh`, `/usr/bin/infocmp`, `/usr/sbin/mkfs.ext4`, `/sbin/mkfs.ext4`). The walk then requires root ownership and a root of `/usr`. A merged-`/usr` alias is accepted only as a symlink at `/bin` or `/sbin` whose target is checked on its own. `/usr/bin/awk` may pass through the single symlink `/etc/alternatives/awk`. The function returns the original path, so a multicall binary still receives the launcher name as `argv[0]`. On macOS it returns the path unchanged.

`checkLinuxSystemPath` is the same idea for a directory on a child `PATH` (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) and for the kernel ELF interpreter (`/lib/ld-linux-aarch64.so.1` or `/lib64/ld-linux-x86-64.so.2`). Loader aliases under `/lib` and `/lib64` are allowed only here, never as a place to find a client.

`checkLinuxElf` opens a file and checks that it is ELF64, little-endian, version 1, and built for the host CPU (`EM_AARCH64` or `EM_X86_64`). If it has a `PT_INTERP` segment, that interpreter must be the distribution loader for the host CPU, and `checkLinuxSystemPath` must accept the loader path. A static binary has no interpreter and skips that step. The error names the path and does not include file contents.

## Where Linux state may live

`checkStateFilesystem(path, os, create)` walks an absolute state directory. On anything other than Linux it returns `true` and does no work. On Linux the path must be absolute and must not contain `..`.

Each existing component must be a directory owned by the user or root. Group or other write permission fails, with one exception: a non-leaf ancestor owned by root may have the sticky bit set, because other writers still cannot replace a child there. The state directory itself cannot be that shared sticky directory. A missing component makes the function return `false`, unless `create` is set, in which case it creates the directory mode `0700` and checks the result. An ancestor may be a symlink when the user or root owns the link and the resolved target passes the same checks. Someone else must not be able to retarget `/home`.

The opened directory's mount must be ext4. The type comes from the kernel mount id in `/proc/self/fdinfo` matched against `/proc/self/mountinfo`, not from the ext-family `statfs` magic, so ext2 and ext3 are not accepted and a bind mount reports the filesystem that is actually mounted. `linuxMountType` is that read. It opens with `O_NOFOLLOW`, so a symlink leaf fails instead of being followed.

`checkStateFile` runs the directory check on the parent, then requires the leaf to be a regular file. It opens the file with `O_NOFOLLOW` and `O_NONBLOCK` and checks the descriptor: still a regular file, owned by the user or root, not writable by group or others, and on ext4 even when the file's mount differs from its parent's. A file that disappears between `lstat` and `open` returns `false`. `checkOpenStateFile` is the descriptor half, for a caller that already holds the fd.

## What it exports

| Export | Does |
| --- | --- |
| `detectHostTarget(os?, cpu?)` | Returns the current `HostTarget`, or the OS and CPU strings you pass in. |
| `HostTarget` | `os` of `darwin`, `linux`, or `other`, plus `arch` and `guestArch`. |
| `GuestArch` | `arm64` or `amd64`. `other` is excluded. |
| `hostStatus(target, euid)` | Returns `supported` or `refuse` without touching the filesystem. |
| `HostStatus` | A `HostTarget` plus `support` and a `warning` string, or `warning: null` when supported. |
| `hostSupportLabel(support)` | Returns `refused` for `refuse`, otherwise the status unchanged. |
| `isUnprivileged(euid)` | True when `euid` is a safe integer greater than 0. |
| `releaseArchitecture(target)` | `x86_64` for `x64`, otherwise `target.arch`. |
| `SUPPORTED_VERSION` | `smolvm 1.37.0`. |
| `SMOLVM_SHA256` | SHA-256 of the Linux arm64 and x86_64 tarballs for that version. |
| `currentAccount(os?, uid?, lookup?)` | Effective account. Linux uses NSS. macOS uses `os.userInfo()`. |
| `isAccountId(value)` | True for an integer UID or GID from 0 through `2**32 - 2`. |
| `enableCompiledNss()` | Sends later Linux account lookups through `/proc/self/exe` instead of `getent`. |
| `resolveTrustedExecutable(lookup, name)` | Walks one absolute directory and returns a canonical executable. |
| `ExecutableLookup` | Policy, host, account, directory, and an optional filesystem used by tests. |
| `ExecutablePolicy` | `provider`, `host-login` (client name and optional declared roots), or `engine`. |
| `ExecutableFilesystem` | `lstat`, `readlink`, and `access` for one trust walk. |
| `systemToolPath(path, os?, filesystem?)` | Checks a fixed Linux launcher. Returns `path` unchanged on macOS. |
| `checkLinuxSystemPath(path, target, uid, filesystem?)` | Checks a Linux child `PATH` directory or the ELF interpreter. |
| `checkLinuxElf(path, target, uid)` | Requires a native ELF64 and, when present, the distribution interpreter. |
| `hasOtherWriters(mode)` | True when the group or other write bit is set. |
| `checkStateFilesystem(path, os, create?, filesystem?)` | Checks or creates a Linux state directory on local ext4. Returns `false` if a Linux directory is still missing. |
| `checkStateFile(path, os)` | Checks one Linux state file and its own mount. Returns `false` if the parent or file is missing. |
| `checkOpenStateFile(path, os, descriptor)` | Checks a file the caller already opened with `O_NOFOLLOW`. |
| `linuxMountType(path)` | Mount type of an open path, from the kernel mount id. `unknown` if the id is missing. |

## In the workspace

No workspace dependencies. [`smolvm`](../smolvm/README.md) uses the account, state, ELF, and engine checks before it runs the binary. [`git`](../git/README.md) uses `systemToolPath` for `/usr/bin/git` and `linuxMountType` to warn when bundle scratch is on tmpfs. [`auth`](../auth/README.md) resolves secret providers and host-login clients through `resolveTrustedExecutable`. [`images`](../images/README.md) uses `detectHostTarget` to pick a guest image and `systemToolPath` for digest tools. The CLI calls `hostStatus` at startup and `enableCompiledNss` from the native entry point.

## Tests

From the repository root, run `pnpm exec vp test run packages/host-platform`.

The tests need no VM. `src/linux-mount.fixture.ts` is the workspace test setup in `vite.config.ts`. It stubs Linux mount detection as `ext4`, so directory, ownership, and mode checks still run on the runner's temporary volume.
