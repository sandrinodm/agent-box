# Reference

The commands, options, exit codes, environment variables and on-disk layout of `abx`. `abx help <command>` and `abx help --json` are the source for the command text. This page follows them.

## Synopsis

```text
abx [-C DIR] [--no-git] <command> [options]
abx --version
abx
```

Bare `abx` opens the [TUI](#tui) in an interactive terminal and prints the command overview otherwise (or with `ABX_JSON=1`).

Commands: `<agent>`, `run`, `shell`, `ls` (alias `list`), `net`, `stop`, `rm`, `workspace`, `diff`, `land`, `status`, `image`, `auth`, `tui`, `wizard`, `help`. The built-in agents are `claude`, `codex`, `opencode`, `pi`, `agy` and `cursor`.

## Global options

They can sit before the command name, after it, or between a command and its subcommand (`abx auth -C dir status`).

| Option            | Meaning                                                                                                                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-C DIR`          | Run as if `abx` was started in `DIR`, like `git -C`. Given once. `DIR` must be a directory.                                                                                                                                                                    |
| `--no-git`        | Ignore Git and use the scratch boxes of the current directory. Outside a Git checkout this is already the default. Inside one, the scratch marker `.abx/workspace.json` is written to the working tree as an untracked file; `abx` does not edit `.gitignore`. |
| `-h`, `--help`    | Show help.                                                                                                                                                                                                                                                     |
| `-V`, `--version` | Print `abx <version>` and exit.                                                                                                                                                                                                                                |

`--agent-mode` is a deprecated spelling of `abx help --json`. It is hidden from the help text, still prints the reference and exits, and has `deprecated: true` in the reference.

Option values can be written `--flag value` or `--flag=value`. A value that starts with `-` must use the `=` form. Single-valued options can be given once. `--allow` and `--agents` repeat.

## Launching: `abx <agent>`, `abx run <agent>`, `abx shell`

```text
abx <agent> [box] [options] [-- args...]
abx run <agent> [box] [options] [-- args...]
abx shell [box] [options] [-- command [args...]]
```

Without a box name, a launch reopens the only box in the current scope, fails and lists the names when there are several, or creates one when there are none. Scripts and agents should always name the box and pass `--no-create`. In a Git checkout a new box is named after the current branch unless it is `main` or `master`; otherwise, and in a scratch folder, it is named `task-<8 hex>`. Names match `[a-z0-9][a-z0-9-]{0,39}`. Creating a box named like a command, alias or agent prints a warning.

| Option                           | Applies to | Meaning                                                                                                                                                                     |
| -------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--net off\|restricted`          | run, shell | Network policy at creation. Default: `restricted` when any host is allowed (every agent has endpoints, and `--allow` adds hosts), else `off`. See [network.md](network.md). |
| `--allow HOST`                   | run, shell | Allow one more exact hostname at creation. Repeatable.                                                                                                                      |
| `--agents A,B`                   | run, shell | Also grant these agents at creation. The launched agent is always included. Repeatable. Default: the launched agent; none for `shell`.                                      |
| `-s`, `--session NAME`           | run, shell | Open or reattach to a named session. Default: the agent name, `shell`, or `root-shell` with `--root`.                                                                       |
| `--no-tty`                       | run, shell | Run without a pseudo-terminal, as a one-shot command.                                                                                                                       |
| `--no-create`                    | run, shell | Fail with `no-box` instead of creating a box when the named box, or any box when none is named, does not exist. This is the default when `ABX_JSON=1` is set.               |
| `--create`                       | run, shell | Create a missing box even when `ABX_JSON=1` is set. Giving both `--create` and `--no-create` is a usage error.                                                              |
| `--access masked\|global\|local` | run        | Credential access route at creation. Default: the access saved with `abx auth set`.                                                                                         |
| `--auth-profile NAME`            | run        | Named host-managed or shared guest login profile at creation.                                                                                                               |
| `--root`                         | shell      | Run the shell or command as root.                                                                                                                                           |

Network, granted agents and credential access are fixed when a box is created. The creation options (`--net`, `--allow`, `--agents`, `--access`, `--auth-profile`) are still accepted for an existing box when they match what it recorded, so one command can both create a box and reopen it. A different value fails with `fixed-option`, and `--allow` hosts need only be among the box's allowed hosts. `abx ls <box> --json` shows the recorded values.

Arguments after `--` go to the guest verbatim. Detach from an interactive session with Ctrl-\\ and reattach by running the same command. An interactive shell needs a terminal, so without one supply a command after `--`.

### One-shot launches

A launch is one-shot when it does not attach a terminal: a guest command after `--` for `shell`, `--no-tty` before `--`, or no terminal on stdin and stdout. Agent launches with arguments after `--` still attach a terminal when one exists. `abx` waits for a one-shot command and exits with its status, or with 128 plus the signal number when the command was killed by a signal. SIGTERM and SIGHUP sent to `abx` are forwarded to the command, and so are SIGINT and SIGQUIT sent with `kill`.

A failure that `abx` itself reports in a one-shot launch exits **125**, whatever its code: a missing box or image, a usage error, `--bogus`, `needs-terminal` and so on. Any other status came from the guest, so 1 or 2 can be the agent's own. A failure that smolvm reports while running the command comes back as the command's status. An interactive launch replaces `abx` with smolvm once the box is open, so its status is then the guest's; a failure before that exits 1 or 2.

The headless form for a script or an agent is:

```sh
abx claude fix-auth --no-create --no-tty -- -p "fix the failing test"
```

See [agents.md](agents.md).

## Inspecting

| Command                                       | Meaning                                                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `abx ls [box \| --all] [--sessions] [--json]` | List boxes of the current scope. `-a`, `--all` lists every workspace, with a workspace column. `--sessions` adds each box's terminal sessions. |
| `abx net [box] [--json]`                      | Show a box's verified network mode and allowed hosts.                                                                                          |

Without `--json` and without a terminal, `ls` prints one tab-separated row per box and `net` prints the mode and hosts on one line. The `ls` columns are fixed (name, state, network, machine and access entries, with the workspace after the name for `--all`); new fields appear only in `--json`.

`ls --sessions` is opt-in because it runs one command in each running box to see which sessions are live; plain `ls` runs nothing in the boxes. With `--json` each box gains a `sessions` field. It is `null` unless the box is ready and running, and otherwise lists the recorded sessions:

```json
{
  "name": "claude",
  "program": "claude",
  "conversation": "…",
  "conversationState": "confirmed",
  "running": true
}
```

`running` is whether the session is live in the guest, or `null` when the guest could not be asked. `conversationState` is `pending` until the next launch of the session confirms the conversation. In the terminal table `--sessions` adds one `Session` line per session.

## Status

```text
abx status [--json]
```

Reports whether abx is ready to start boxes and what to run next. It reads the host platform, checks system tools and probes the pinned smolvm version. On Linux it checks read and write access to the KVM character device. It starts no VM, does not create `ABX_HOME` and writes no workspace marker, so it is safe to run first. `--json` prints:

```json
{
  "home": { "path": "…", "layout": 2, "exists": true },
  "host": {
    "os": "darwin",
    "arch": "arm64",
    "guestArch": "arm64",
    "support": "supported",
    "warning": null
  },
  "requirements": [
    { "name": "sqlite3", "ok": true, "required": true, "detail": "/usr/bin/sqlite3", "hint": null }
  ],
  "backend": { "binary": "…/smolvm", "version": "smolvm 1.37.0", "supported": true },
  "image": {
    "present": true,
    "template": "template-…",
    "agents": ["claude"],
    "digest": "…",
    "guestArch": "arm64",
    "metadataVersion": 2,
    "artifactDigest": "…"
  },
  "agents": [{ "name": "claude", "inImage": true, "ready": false, "auth": {} }],
  "workspace": {
    "id": null,
    "kind": "scratch",
    "name": "work",
    "folder": "…",
    "registered": false,
    "recordedPath": null,
    "directory": null,
    "boxes": { "live": 0, "archived": 0 }
  },
  "next": [{ "argv": ["abx", "auth", "set", "claude"], "needsTerminal": true, "reason": "…" }]
}
```

- `home.layout` is `null` for a missing or empty home.
- `host.support` is `supported` on Apple Silicon and for unprivileged users on arm64 or x86_64 Linux. `refuse` (Linux root, an unknown effective UID, or another architecture) allows only `help`, `--version`/`-V`, `--agent-mode` and `status`; other commands fail with `host-unsupported` (exit 125). See [Linux host issues](troubleshooting.md#linux-host-issues).
- `requirements` has one row per applicable tool or device. Rows with `required: false` are advisory, and `unsafe: true` marks a failed trust check. Missing requirements carry a `hint`, tailored to `/etc/os-release` on Linux.
- `backend.error` describes a missing, untrusted or wrong-version smolvm. The first missing hard requirement takes priority in `next`.
- `image` is `null` when the image metadata is damaged (`next` then suggests `abx image build --rebuild`). On a fresh home with no installed image, `present` is `false`, `agents` is `[]`, and `template`, `digest`, `guestArch`, `metadataVersion` and `artifactDigest` are `null`. `guestArch` must match `host.guestArch` (`amd64` on x86_64, `arm64` on arm64); metadata v2 images are not reused across architectures, pins or modified bytes. The pack is not hashed here; it is verified when a box is created.
- `agents[].auth` is the entry for that agent from `abx auth status --json`. `ready` means the agent is in the image (for a compatible host architecture) and has a saved sign-in.
- `workspace` is `abx workspace --json`, or `null` when the folder cannot hold boxes.
- `next` lists setup steps in order. For a manual fix such as enabling KVM or verifying and extracting a release, `argv` is empty and `reason` gives the instructions. Package-manager commands include their arguments, and `sudo` and `xcode-select` commands set `needsTerminal`. `argv` has no placeholders. `needsTerminal` is `true` for commands that prompt or attach a terminal, such as `abx auth set <agent>` without `--from`.

`abx image` alone prints the `image` part of this document.

### Host requirements

`abx status` inspects fixed paths and never searches `PATH`. Missing required dependencies fail the commands that need them with `host-dependency-missing`.

| Requirement                        | Required        | Platforms     | Path / check                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | --------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smolvm`                           | yes             | macOS, Linux  | Exact version `smolvm 1.37.0`. On Linux, the release tarball (SHA-256 `x86_64` `899dce2a1145f0a0519a41e7a13a7c5cad49dc530d29a4f4aac19d57cd567775`, `arm64` `8c5658f493c52c892251af43fff687d536e2dea7d1862aaffc9f513a91a825b1`) extracted to `~/.smolvm` or `/opt/smolvm`; the install tree is validated before running even `--version`. |
| `KVM`                              | yes             | Linux         | `/dev/kvm` character device readable and writable by the invoking user (`sudo usermod -aG kvm <user>`, then log in again).                                                                                                                                                                                                               |
| `sqlite3`                          | yes             | macOS, Linux  | `/usr/bin/sqlite3` (evidence verification on every open; OpenCode host login).                                                                                                                                                                                                                                                           |
| `git`                              | yes (Git boxes) | macOS, Linux  | `/usr/bin/git` ≥ 2.39 (`symbolic-ref --no-recurse`).                                                                                                                                                                                                                                                                                     |
| `timeout`, `mkfifo`, `sleep`, `rm` | yes             | macOS, Linux  | `/usr/bin/timeout`, `/usr/bin/mkfifo`, `/bin/sleep`, `/bin/rm`.                                                                                                                                                                                                                                                                          |
| `sha256sum` / `shasum`             | yes             | Linux / macOS | `/usr/bin/sha256sum` on Linux, `/usr/bin/shasum` on macOS (pack digest verification).                                                                                                                                                                                                                                                    |
| `mkfs.ext4`                        | optional        | macOS, Linux  | `/usr/sbin/mkfs.ext4`, `/sbin/mkfs.ext4`, plus Homebrew `e2fsprogs` and `/usr/local/bin` on macOS.                                                                                                                                                                                                                                       |
| `pass`                             | optional        | macOS, Linux  | `/usr/bin`, `/bin`, `/usr/local/bin` (plus `/opt/homebrew/bin` on macOS).                                                                                                                                                                                                                                                                |
| `secret-tool`                      | optional        | Linux         | `/usr/bin`, `/bin`, `/usr/local/bin`. Requires an unlocked D-Bus Secret Service session.                                                                                                                                                                                                                                                 |
| `infocmp`                          | optional        | macOS, Linux  | `/usr/bin/infocmp` (`ncurses-bin` / `ncurses` / `ncurses-utils` on Linux).                                                                                                                                                                                                                                                               |

Additional secret providers (`gopass`, `sops`, `op`, and Linux-only `systemd-creds` where `systemd-creds --user` is supported) are resolved on demand from fixed trusted system directories; see [authentication.md](authentication.md#secrets-from-the-host).

## Stopping and removing

| Command                                                    | Meaning                                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `abx stop [box \| --all] [--force] [--if-exists] [--json]` | Stop a box and keep its disk. `-a`, `--all` stops every managed box. `--force` stops a box with active guest processes or one whose policy cannot be verified. Unflushed guest writes can be lost.                                          |
| `abx rm <box>... [--force] [--if-exists] [--json]`         | Delete each box's machine and its Git staging repository, then move the box directory, with its `box.json` and agent transcripts, to the workspace's `archive/`. See [git-workflow.md](git-workflow.md#removing-a-box) for what it refuses. |

Both can be repeated. Stopping a stopped box succeeds. `--if-exists` makes a named box that does not exist a success: `stop` reports it as `absent` and `rm` lists it under `absent`. Without it a missing box fails with `no-box`. `--json` prints:

```json
{ "results": [{ "name": "fix-auth", "id": "…", "result": "stopped" }], "failed": [] }
```

for `stop`, where `result` is `stopped`, `already-stopped`, `force-stopped` (a running box whose policy could not be verified, with `--force`) or `absent` (`id` is then `null`), and

```json
{
  "removed": [
    { "name": "fix-auth", "id": "…", "archive": "…", "transcripts": "…", "machine": "deleted" }
  ],
  "absent": [],
  "failed": []
}
```

for `rm`, where `machine` is `deleted` or `missing` (a box removed with `--force` after its machine was gone, unless it holds a shared guest login profile). `transcripts` is the archived transcript directory. With several boxes, or `stop --all`, a failure on one does not stop the others: the document is still printed on stdout with the failure in `failed` (`{"name", "error": {code, message, hint, retryable}}`), `abx` exits 1 and prints no error envelope.

## Git round trip

| Command                                                              | Meaning                                                                                                                          |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `abx diff [box] [--stat [--json]] [--merge \| --squash]`             | Review the guest's commits. The patch goes to stdout and the summary to stderr. `--stat` prints a diffstat instead of the patch. |
| `abx land [box] [--merge \| --squash] [--allow-executable] [--json]` | Apply the last review to the host checkout. `--allow-executable` accepts changes to execution-sensitive paths.                   |

Without `--merge` or `--squash` the mode is fast-forward. See [git-workflow.md](git-workflow.md).

`diff --stat --json` prints the diffstat and records the review for `land`, like the other forms. `added` and `removed` are `null` for a binary file:

```json
{
  "box": "fix-auth",
  "mode": "fast-forward",
  "commits": 2,
  "files": [{ "path": "src/a.ts", "added": 10, "removed": 2 }],
  "reviewRecorded": true
}
```

`--json` without `--stat` is a usage error. `land --json` prints:

```json
{
  "box": "fix-auth",
  "mode": "fast-forward",
  "result": "landed",
  "head": "…",
  "landed": "…",
  "staged": false
}
```

`result` is `already-landed` when the guest tip, destination checkout and branch, landing mode, and applied result still match the completed landing. The applied result is the resulting commit for fast-forward or merge, or the unchanged HEAD and staged tree for squash. Run `abx diff` again to target a different checkout or branch. `head` is the checkout's HEAD afterwards, `landed` the guest commit recorded as landed, and `staged` is `true` when this invocation stages a squash.

## Workspaces

A workspace is the identity of a Git repository or a scratch folder. It ties the folder to its boxes, so moving or renaming the folder keeps them. The identity is a random id (a UUID) in a marker file: `<git common dir>/abx/workspace.json` for a Git checkout, `<folder>/.abx/workspace.json` for a scratch folder. The marker holds only `{"id": "..."}`. All worktrees of one repository share the marker, because they share the common directory. A scratch workspace is exactly the current directory, with no search of parent directories. The boxes and the workspace's record are under `$ABX_HOME/workspaces/<name>-<id8>/`, where `<name>` is a slug of the folder name when the workspace was first used and `<id8>` the first 8 hex digits of its id (more on a collision). The directory name is a label. `abx` finds a workspace by the id in its `workspace.json`.

The first launch in a folder writes the marker and registers the workspace. Commands that only read, such as `abx ls`, never write a marker. A marker is untrusted input, since a downloaded folder can ship one. It can only select an id, never a path, and a marker that is not exactly one valid id is an error and is never replaced silently.

```text
abx workspace [--json]
abx workspace ls [--json]
abx workspace link <name | id | path> [--force] [--json]
abx workspace new [--force] [--json]
```

| Command                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `abx workspace`               | Show the workspace of the current folder: id, name, kind (`git` or `scratch`), folder, state directory, and live and archived box counts. Without a marker it says there is no workspace yet.                                                                                                                                                                                                                                             |
| `abx workspace ls`            | List every registered workspace: name, kind, live and archived box counts, status, short id and path. The status is `ok`, `missing folder` (the recorded folder is gone) or `id differs` (the marker there is missing, invalid or has another id). A damaged workspace directory is listed with its error.                                                                                                                                |
| `abx workspace link <target>` | Attach the current folder to an existing workspace and its boxes. Use it after moving or re-cloning a folder whose marker was lost, or after copying a folder whose boxes should follow the copy. `<target>` is a full id, the first 8 hex digits of one, a directory name under `workspaces/`, a recorded path, or a workspace name, tried in that order. Several matches for a short id or name are an error that lists the candidates. |
| `abx workspace new`           | Give the current folder a new, empty workspace. Use it in a copy that should not share boxes with the original. The original keeps its workspace and boxes.                                                                                                                                                                                                                                                                               |

`link` refuses when the workspace is of the other kind (a scratch workspace needs `--no-git`), when the folder's current marker names another workspace that still has live boxes, when a live Git box starts from a commit this repository does not have, or, without `--force`, when the recorded folder still exists and carries the same marker. With `--force` that folder then looks like a copy. `new` refuses when this folder is the recorded owner of its workspace and that has live boxes, since they would be unreachable from here; `--force` replaces the marker anyway and `abx workspace link <id>` brings them back. Neither command moves box directories. `--json` is available on all four forms. `link` and `new` print `{"id", "path", "boxes": {"live", "archived"}}` for the workspace the folder now belongs to; the other shapes are in `abx help --json`.

**Copies.** A copied folder keeps its marker. While the original still exists, `abx` warns in the copy and the boxes stay with the original; see [Workspaces](troubleshooting.md#workspaces).

**Refused folders.** `abx` refuses to use `$HOME` as a scratch workspace, any folder whose `.abx` would be `ABX_HOME`, and any workspace inside `ABX_HOME`, with `abx does not use <dir> as a workspace. cd into a project folder or pass -C DIR.` A Git checkout rooted at `$HOME` is allowed, because its marker is in `.git/abx/`.

## Image

```text
abx image [--json]
abx image build [--rebuild] [agent...] [--json]
```

`build` builds the base image new boxes start from. With no agent names it includes all six. `--rebuild` builds again even if a matching template exists. Existing boxes keep their image. A build takes several minutes. Without a terminal on stderr, each step is printed as one `abx: <step>` line, for example `abx: Install claude <version>`, so the build is not silent. Each agent installation has a 10-minute host deadline. `build --json` prints `{"template", "digest", "agents", "guestArch", "metadataVersion", "artifactDigest", "reused"}`; `reused` is `true` when an intact image with the same agents already existed and nothing was built.

`abx image` alone shows the installed image and its agents, or says how to build one. It reads the image metadata and does not hash the pack. `abx image --json` prints `{"present", "template", "agents", "digest", "guestArch", "metadataVersion", "artifactDigest"}`, the same object as `image` in `abx status --json` (with `null` values on a fresh home). Images match the host architecture (`x86_64` → `amd64`, `arm64` → `arm64`) and are not reused across architectures, pins or modified bytes.

## Authentication

```text
abx auth [--json]
abx auth status [agent | github] [--json]
abx auth status --box NAME [--json]
abx auth set <agent> [--provider PROVIDER] [--mode MODE] [--access ACCESS] [--from URI]
abx auth set <agent> --provider PROVIDER --mode MODE --profile NAME
abx auth set github --repo OWNER/REPO --checkout PATH --from URI
abx auth login <agent> [--provider PROVIDER] [--mode MODE] [--profile NAME]
abx auth verify <agent>
abx auth refresh <box> [agent]
abx auth revoke <box> [agent]
```

| Subcommand | Meaning                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`   | Modes, saved settings and verification. `abx auth` alone is `abx auth status`.                                                                |
| `set`      | Save how an agent authenticates. `--from` takes a secret reference. `--profile` selects an existing host-managed login.                       |
| `login`    | Sign in to a host-managed profile with the native client and select it. The profile defaults to `default`. Only for modes with masked access. |
| `verify`   | Probe the configured host credential on the active image. Starts a short-lived box and can incur provider charges.                            |
| `refresh`  | Refresh the host-managed credentials bound to a running box.                                                                                  |
| `revoke`   | Remove the credential bindings of a box.                                                                                                      |

`--mode` defaults to `api-key`. `abx help auth <agent>` lists the modes and routes of one agent. See [authentication.md](authentication.md). The `github` subject can store a repository mapping, but GitHub credential binding is disabled.

## TUI

`abx tui`, or bare `abx` in a terminal, opens an interactive dashboard with tabs for the current repository's boxes, all boxes, sessions, authentication and system readiness. It needs a terminal. `abx --no-git tui` shows the scratch boxes of the current folder.

## Wizard and help

`abx wizard` needs an interactive terminal. It builds a command from menu choices, shows the exact command, and either prints it ("Print command") or runs it ("Run command"). Its actions are: Launch an agent, Open a shell, Review work, Land work, List boxes, Stop a box, Delete a box, Set up authentication, Build an image and Workspace. Review and land are hidden outside a Git checkout.

The wizard reads `abx status` once before it draws. Without an image, "Build an image" comes first and is marked `required`, and the actions that start a box are marked `needs an image` and lead to the image menu. Agents are marked `not in image` or `no sign-in`. Actions that need a saved box are marked `no boxes` when the workspace has none. Actions that take an existing box offer a picker of the boxes in scope, running ones first; launch and shell add "New box…" for a new name. Every preview names the box explicitly. When smolvm is unsupported or the image metadata is damaged, the wizard shows no badges and asks for a box name as text. Land asks for the mode and can preview the matching `abx diff` first. Set up authentication offers the modes and access routes of the agent and previews `abx auth set`, which prompts on the terminal. The Delete preview does not add `--force`.

`abx help [command [subcommand | subject]]` prints help. Its "Start here" section lists the first steps: `abx status`, `abx image build`, `abx auth set claude`, `abx claude fix-auth`, `abx diff fix-auth` and `abx land fix-auth`. `abx help --json` prints the versioned JSON reference. See [Machine-readable output](#machine-readable-output).

## Machine-readable output

`abx help --json` is the command reference and the source for everything below. Results go to stdout. A command accepts `--json` when its reference entry has a non-null `json` field, which holds the shape; this page shows them next to their commands. JSON on stdout is pretty-printed.

### Error envelope

A failure exits non-zero with empty stdout. When JSON was requested, the last line of stderr is a single-line JSON object:

```json
{
  "error": {
    "code": "no-box",
    "message": "No managed box has that name in this scratch directory.",
    "hint": null,
    "retryable": false
  }
}
```

JSON is requested by `--json` among the arguments before `--`, or by `ABX_JSON=1`. This holds for usage errors too, so `abx bogus --json` also gets an envelope. Earlier stderr lines (notices, progress) can precede the envelope, so read the last line.

- `code` is one of the codes below and is stable. Match on it, not on the message.
- `message` says what went wrong. `hint` is the command or step that resolves it, or `null`. Both may name this box or this command and are not stable.
- `retryable` is `true` when running the same command again may succeed.

Commands that act on several boxes report partial failures in `failed[]` instead; see [Stopping and removing](#stopping-and-removing).

Without `--json` and without `ABX_JSON`, a failure is an error block on a terminal, or one `abx: <message> <hint>` line when stderr is redirected.

### Error codes

Package codes (the image, review, landing and authentication rows at the end) pass through unchanged. The exit status of a failure is 1, or 2 for `usage`, or 125 in a one-shot launch or when Linux host policy refuses the command at entry. `abx help --json` lists the same codes under `errors`. Troubleshooting by code: [troubleshooting.md](troubleshooting.md#error-codes).

| Code                           | Meaning                                                                            | Retryable |
| ------------------------------ | ---------------------------------------------------------------------------------- | --------- |
| `usage`                        | Unknown command, option or argument, or a malformed value.                         | no        |
| `no-box`                       | The named box does not exist.                                                      | no        |
| `ambiguous-box`                | No box was named and the workspace has more than one.                              | no        |
| `box-exists`                   | A box with that name already exists.                                               | no        |
| `box-running`                  | The box is running; stop it first.                                                 | no        |
| `box-busy`                     | The box has active guest processes, or its login profile is in use by another box. | no        |
| `box-incomplete`               | The box was never fully created.                                                   | no        |
| `unlanded-commits`             | The box has commits that were never landed.                                        | no        |
| `machine-missing`              | The VM behind the box is gone.                                                     | no        |
| `fixed-option`                 | A creation option differs from the value the box was created with.                 | no        |
| `agent-not-in-image`           | The base image does not contain the agent.                                         | no        |
| `not-git`                      | The command needs a Git workspace.                                                 | no        |
| `needs-terminal`               | The command needs an interactive terminal.                                         | no        |
| `workspace-refused`            | The workspace cannot be used for boxes.                                            | no        |
| `workspace-conflict`           | The workspace identity conflicts with another checkout.                            | no        |
| `layout-mismatch`              | ABX_HOME has an unsupported layout.                                                | no        |
| `policy-mismatch`              | The VM does not match the network or mount policy recorded for the box.            | no        |
| `lock-busy`                    | Another abx process holds the lock; retry shortly.                                 | yes       |
| `host-unsupported`             | Host policy refuses this operation on the current platform or as root.             | no        |
| `host-dependency-missing`      | A host dependency required by this command is missing or unusable.                 | no        |
| `backend-unsupported`          | The backend configuration could not be opened.                                     | no        |
| `backend-failed`               | smolvm failed to carry out a request.                                              | no        |
| `image-missing`                | No base image is installed.                                                        | no        |
| `image-invalid`                | The installed base image is damaged.                                               | no        |
| `image-changed`                | The installed base image changed on disk.                                          | no        |
| `review-stale`                 | The reviewed changes or destination moved since abx diff.                          | no        |
| `landing-mode-mismatch`        | The review was prepared for another landing mode.                                  | no        |
| `dirty-worktree`               | The destination checkout has uncommitted changes.                                  | no        |
| `worktree-conflict`            | The landed files overlap local changes in the destination.                         | no        |
| `executable-paths-unconfirmed` | The changes touch host or CI executable paths that were not confirmed.             | no        |
| `auth-unavailable`             | The selected agent authentication is unavailable.                                  | no        |
| `invalid-access`               | The --access value is not supported.                                               | no        |
| `internal`                     | An unclassified failure.                                                           | no        |

`box-exists` is reported only when the TUI asks for a new box and that name is taken. Reopening a box from the command line with the same creation options succeeds, and different options fail with `fixed-option`.

### Reference metadata

`schemaVersion` in the reference is 5 and changes with the contract. Each command entry also carries:

| Field                   | Meaning                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal`              | `never`, `always`, or `unless <condition>`: whether the command needs an interactive terminal. `abx` enforces it and fails with `needs-terminal`. `run` is `never`, `abx tui`, `abx wizard` and `abx auth login` are `always`, `shell` is `unless a guest command follows --`, and `abx auth set` is `unless --from is given or the mode needs no secret`. |
| `startsBox`             | `true` when the command may start the box's VM: launches, `diff`, `land`, and `rm` (it checks for unlanded commits).                                                                                                                                                                                                                                       |
| `bootsProbeMachine`     | `true` when the command starts a short-lived probe machine and can incur provider charges (`abx auth verify`).                                                                                                                                                                                                                                             |
| `acceptsGuestArguments` | `true` when arguments after `--` go to the guest.                                                                                                                                                                                                                                                                                                          |

Each option has `appliesAt` (`creation` for options that only matter when a box is created and must equal the recorded value afterwards), `hidden`, `deprecated`, `repeatable`, `choices` and `default`. `errors` lists the codes, `output.errors` describes the envelope, and `environment` lists `ABX_HOME`, `ABX_SMOLVM`, `ABX_SMOLVM_STATE_DIR`, `ABX_JSON`, and `NO_COLOR`.

## Exit codes

| Code  | Meaning                                                                                                                                             |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Success.                                                                                                                                            |
| 1     | The command failed.                                                                                                                                 |
| 2     | Usage error: unknown command, option or argument, a missing or bad option value, conflicting flags, an invalid name.                                |
| 125   | Linux host policy refused the command at entry, or a one-shot `run` or `shell` failed in `abx` itself. See [One-shot launches](#one-shot-launches). |
| 128+n | A one-shot command was killed by signal `n`, for example 143 for SIGTERM.                                                                           |

In a one-shot launch only 125 means `abx` failed; see [One-shot launches](#one-shot-launches). Results and JSON go to stdout. Diagnostics, progress and errors go to stderr, and errors start with `abx: ` when stderr is not a terminal.

## Environment variables

| Variable               | Meaning                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ABX_HOME`             | Absolute directory for host state. Default `~/.abx`. It holds the saved auth configuration too. On Linux, must reside on local `ext4`.                                                                                                                                                                  |
| `ABX_SMOLVM`           | Absolute path to the smolvm executable (used exclusively when set, with no fallback). When unset, macOS checks `~/.local/bin/smolvm`, `/opt/homebrew/bin/smolvm`, `/usr/local/bin/smolvm`; Linux checks `~/.local/bin/smolvm`, `/usr/local/bin/smolvm`, `/opt/smolvm/smolvm`. `PATH` is never searched. |
| `ABX_SMOLVM_STATE_DIR` | Absolute directory for smolvm machine state. On Linux, must reside on local `ext4`.                                                                                                                                                                                                                     |
| `ABX_JSON`             | Set to `1` to report failures as the JSON error envelope even without `--json`, and to make `run` and `shell` fail instead of creating a missing box (as `--no-create` does; `--create` overrides it). Results on stdout are unchanged.                                                                 |
| `TMPDIR`               | Standard temporary directory for Git bundle scratch. On Linux, if scratch resolves to `tmpfs`, `abx` warns that bundles use memory; point `TMPDIR` to a disk-backed directory to avoid this.                                                                                                            |
| `NO_COLOR`             | Disable colors on terminals (also off when `TERM=dumb`).                                                                                                                                                                                                                                                |

Relative values for `ABX_HOME`, `ABX_SMOLVM`, and `ABX_SMOLVM_STATE_DIR` are rejected. State from older releases in `~/.agent-box` and `~/.config/agent-box` is not read.

## Files on the host

```text
$ABX_HOME/                                       default ~/.abx
  layout.json                                    {"layout": 2}, checked before anything else in the home
  config.toml                                    saved auth selections and secret references
  logs/YYYY-MM-DD.jsonl                          private host diagnostics, seven UTC dates
  locks/                                         every lock abx owns, created on demand, never deleted
    config.lock                                  config.toml writes
    workspaces.lock                              creating workspace directories, writing any workspace.json
    images/build.lock                            image builds
    images/<template id>.auth.lock               receipts and credential-bound starts of one template
    images/<template id>.<receipt file>.lock     one verification receipt
    profiles/host/<agent>/<profile>.lock         one host login profile
    profiles/guest/<agent>/<name>.lock           one guest login profile
    workspaces/<workspace id>/<box>.lock         one box, held by every command that changes it
    workspaces/<workspace id>/<box id>.renew.lock   the renewal worker of one box
  images/
    current.json                                 the active template
    template-<id>/base.smolmachine               published template, read-only
    template-<id>/auth-<hash>.verified           verification receipts for that template
  profiles/
    host/<agent>/<profile>/                      native host login for masked access (codex, pi, opencode)
    host/<agent>/.login-XXXXXX/                  a login in progress
    guest/<agent>/<name>/profile.json            shared guest login profile (global access)
  workspaces/
    <name>-<id8>/
      workspace.json                             version, id, kind, name, path, lastUsed
      boxes/<box>-<id8>/
        box.json                                 box identity, network, bindings, auth selection; a box is live while this exists
        staging.git/                             host-owned Git staging repository
        transcripts/                             shared with the guest at /abx/transcripts
      archive/<box>-<id8>/                       box.json and transcripts/ of a box removed with rm

<git common dir>/abx/workspace.json              {"id": "..."}, the marker of a Git workspace
<git common dir>/abx/workspace.lock              guards writes of that marker
<git common dir>/abx/land.lock                   guards landing into this repository
<folder>/.abx/workspace.json                     the marker of a scratch workspace
<folder>/.abx/workspace.lock                     guards writes of that marker
```

TOML is what you edit and JSON is what `abx` writes. `config.toml` is the only file meant for editing, and it holds references, never secret values. `abx` creates directories in the home with mode 0700 and files with mode 0600, and refuses a home that is a symlink, belongs to someone else, is open to other users, or has another layout (see [The abx home](troubleshooting.md#the-abx-home)). Nothing is migrated from older layouts. On Linux, `ABX_HOME` and the smolvm state root must be on local `ext4`.

smolvm keeps its machine database and VM cache under `ABX_SMOLVM_STATE_DIR`, or the account home when unset.

The markers and the landing lock stay outside the home so they hold across different `ABX_HOME`s that use the same folder or repository. Lock files are never renamed or deleted, and none lives in a directory that `rm` moves.

`transcripts/` is the only host directory a box mounts, at `/abx/transcripts`. Claude Code and Codex keep their transcripts there, and Claude's `cleanupPeriodDays` is raised in the guest so they are not deleted after 30 days. It is untrusted guest output: the guest can change, delete or fill it, and its symlinks appear as real host symlinks, so read it without following symlinks. `rm` moves it to `archive/` with the rest of the box directory and never deletes it.
