# @agent-box/host-platform

Host identity, executable trust, and Linux state checks. Callers use this instead of reading `process.platform`, searching `PATH`, or trusting a path they were given.

```ts
import { detectHostTarget, hostStatus } from '@agent-box/host-platform';

const status = hostStatus(detectHostTarget(), process.geteuid?.());
```

`hostStatus` does not open files or probe smolvm. On macOS the executable and state checks return the path unchanged. The gate still applies.

## Hosts

`detectHostTarget()` accepts Node names (`darwin`, `linux`, `arm64`, `x64`) and kernel or OCI names (`aarch64`, `x86_64`, `amd64`). Anything else is `other`. `guestArch` spells `x64` as `amd64`.

| Host                            | Result      |
| ------------------------------- | ----------- |
| Linux, UID > 0, arm64 or x86_64 | `supported` |
| Linux, UID 0 or unknown UID     | `refuse`    |
| macOS arm64                     | `supported` |
| Anything else                   | `refuse`    |

`releaseArchitecture` spells `x64` as `x86_64` for a smolvm archive name. `SUPPORTED_VERSION` is `smolvm 1.38.2`. `SMOLVM_SHA256` is that version's Linux tarball digest.

## Account

`currentAccount()` does not trust `$HOME`. On Linux it looks the effective UID up with `/usr/bin/getent passwd <uid>` until `enableCompiledNss()` switches the lookup to `/proc/self/exe _nss`. A linked home is stored as its real path when `realpath` succeeds. On macOS it is `os.userInfo()`. `isAccountId` rejects the POSIX all-ones sentinel.

## Executables

`resolveTrustedExecutable(lookup, name)` walks one absolute directory, including `..` inside a symlink, and stops at 40 links. It does not search `PATH`. Every component must be owned by root or the calling UID. Group or other write permission fails the check. On Linux the group-write bit is also the POSIX ACL mask.

| Policy       | Accepted launchers                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine`     | `smolvm` in `~/.local/bin`, `/usr/local/bin`, `~/.smolvm`, or `/opt/smolvm`. On macOS, also `/opt/homebrew/bin`.                                                            |
| `provider`   | A command in `/usr/bin`, `/bin`, `/usr/local/bin`, or, on macOS, `/opt/homebrew/bin`.                                                                                       |
| `host-login` | Those system directories. The client itself may also live in `~/.local/bin`, and on macOS in `~/Library/pnpm/bin`. `pi` may add `~/.pi` when the caller declares that root. |

macOS host-login clients under `/opt/homebrew/` may be group-writable by the admin group (gid 80) when others cannot write. That exception does not apply on Linux, or to providers and the engine.

`systemToolPath` checks a fixed launcher such as `/usr/bin/git` or `/usr/bin/sqlite3`. On Linux it must be root-owned under `/usr`. A merged-`/usr` alias is accepted only as a symlink at `/bin` or `/sbin`. `/usr/bin/awk` may pass through `/etc/alternatives/awk`. `checkLinuxElf` requires ELF64, little-endian, built for the host CPU, and a distribution interpreter when the binary has one.

## Linux state

`checkStateFilesystem` walks an absolute directory. Each component must be owned by the user or root, and not writable by the group or others. A sticky root-owned ancestor is allowed. The state directory itself cannot be that shared directory. The mount must be ext4, read from `/proc/self/mountinfo` with `O_NOFOLLOW`, so ext2, ext3, and a bind mount of something else are refused.

`checkStateFile` checks the parent, then the file. A missing directory or file returns false. Pass `create` to make missing directories mode `0700`.
