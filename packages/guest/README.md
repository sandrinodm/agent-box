# @agent-box/guest

The program that runs inside a box, and the host helpers that build its command line. Image builds install it at `/usr/local/libexec/abx-guest` (`root:root`, mode `0755`). `/usr/local/libexec/abx-session` wraps the interactive terminal. Host code calls `guestCommand` and runs the argv that comes back.

`scripts/build-embedded.mjs` bundles `src/main.ts` and `scripts/abx-session.sh` into `src/generated/`. [`images`](../images/README.md) hashes `GUEST_CLI_DIGEST` and `GUEST_SESSION_DIGEST` into the image recipe, so a guest change invalidates older templates.

## How a call runs

`guestCommand(name, payload, options)` returns:

```text
timeout --kill-after=<killAfter> <timeout> node [nodeFlags...] /usr/local/libexec/abx-guest <name> <json>
```

`timeout` is required. `killAfter` defaults to `1s`. The payload is checked against that command's type, then decoded again inside the VM. A missing name or payload exits 1 with no output.

An unexpected throw is redacted. `codex-auth` prints `Could not prepare the Codex guest login.` `install-agent` and `verify-guest` may print `error.message`, because that message is the image-build failure. Every other unexpected failure exits 1 with an empty stderr, except `claude-probe`, which exits 2.

Credential files and config merges go through `src/files.ts`. A home is the caller's own directory, never `/root`. Directories are created mode `0700` and files mode `0600`. Reads and writes refuse a symlink, a second hard link, a wrong owner, or a file that changes between the size check and the read.

## Session wrapper

`abx-session` is POSIX `sh`. Anything other than these two modes exits 2.

### `save-cursor`

Runs the command, saves the cursor, and creates `marker` before exiting with the command's status. The marker is how `wrap` knows the session ended cleanly.

### `wrap`

Runs the dtach command and, on success, replaces dtach's own exit lines. A remaining socket prints the detached line. A marker restores the cursor and prints the ended line. A non-zero status is left alone.

## Commands

### `merge-json`

Merges `update` into a JSON file under the guest home. `path` is home-relative segments. `privateDirectories` are created mode `0700`, and an existing directory with group or world access is refused. `defaults` applies only when the file does not exist. `requireEnv` must be set before any directory is created.

### `require-env`

Exits 0 when the named variable is non-empty.

### `codex-auth`

Writes the managed Codex login stub into `$CODEX_HOME/auth.json`. The account id and access handle come from environment variables, not from the JSON. The handle must match `handlePattern`. The stub JWT expires after `identityLifetimeSeconds` and ends with `stubSignature`. An existing file larger than `maxBytes` is refused.

### `opencode-auth`

Imports a managed ChatGPT handle into OpenCode's auth store. `$XDG_DATA_HOME` must already resolve to `dataDirectory`. `opencode auth` runs with the payload's timeout and output limit.

### `claude-probe`

Opens `path` with `O_NOFOLLOW` and looks for a `user` or `assistant` JSONL entry whose `sessionId` is `id`. Exit 0 means that dialogue is present, 1 that the file is absent, 2 that the path is unsafe or not valid JSONL, and 3 that the file parsed with no matching dialogue.

### `profile-transfer`

Reads or writes one credential file over base64 stdio. `home` must be the caller's own non-root home. `directory` cannot contain `..`. `format` is `codex`, `claude`, or `opaque`. `maxBytes` bounds the file and the extracted grant.

### `install-agent`

Downloads and installs one pinned agent during image build. Downloads are capped at 256 MiB. A digest mismatch, a path that escapes the archive, or a wrong ELF architecture fails the install.

#### `npm-lock`

Installs an embedded npm project. The only profile is `pi-1.6.1`: the published Pi lockfile plus the eight SHA-512 values added in this repo.

#### `npm-tarball`

Installs one registry tarball checked against a Subresource Integrity digest. `native`, when set, installs a platform ELF beside it and symlinks the launcher.

#### `tarball`

Installs one archive member at `executable`. `hash` is `sha256` or `sha512`. The ELF must match `guestArch`.

#### `directory-tarball`

Installs a directory archive at `target`. `requiredFiles` must be present, and `launcher` must be an ELF of `guestArch`.

### `verify-guest`

Checks a restored template before it is published. The process must be `agent`, uid 1000, gid 1000. `/work` must be writable. `git`, `dtach`, `tic`, `curl`, `getent`, `timeout`, and `ps` must be on `PATH`. `dpkg --print-architecture` must equal `guestArch`. The build marker must be gone. Both helpers must be root-owned, mode `0755`, and match the expected digests. `blockedHost` must fail DNS, and `http://1.1.1.1/` must fail `curl`.

### `verify-egress`

`blockedHost` must fail `getent ahosts`. Optional IPv4, metadata, and IPv6 probes must also fail. The IPv6 default is `http://[2606:4700:4700::1111]/`. Each probe is limited to 4 seconds.

### `git-seed`

Inits an empty `/work` with `format` (`sha1` or `sha256`), fetches `sourceRef` from `bundle`, and checks out `branch` at `base`.

### `git-pack`

Writes a bundle of `ref` excluding `base` to `output`, created with `O_EXCL` and mode `0600`. Output larger than `maxBytes` kills Git and deletes the file.

### `link-transcripts`

Points each agent's transcript path at `shareDir`, the guest side of `/abx/transcripts`. An existing directory is copied into the share and removed. A symlink that already points at the share is left alone. `$HOME` must be set.

### `claude-retention`

Writes `cleanupPeriodDays` into Claude's managed settings when that file does not exist. An existing file is left untouched.

### `live-sockets`

Reads `/proc/net/unix`. `prefix` prints listening sockets under that prefix. `exactPath` prints nothing and exits 0 when that socket is listening, 1 when it is not.
