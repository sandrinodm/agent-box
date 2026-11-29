# agent-box app design

> [!NOTE]
> **Status: Deferred (post-v0).** Parked until at least 2 weeks of daily CLI usage confirm that
> juggling multiple boxes warrants a desktop companion app and the CLI `--json`/`events` contract
> it requires.

| Dependency of the app                                                                | State                                                                                         |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| The app itself                                                                       | Not started. `abx tui` covers the terminal side of "see every box".                           |
| `abx ls --json`, `abx net --json`, `abx auth status --json`                          | Shipped. Shapes are in `abx help --json`.                                                     |
| `abx diff --stat --json`, `abx land --json`, `rm`/`stop`/`status`/`workspace --json` | Shipped.                                                                                      |
| `abx events` stream                                                                  | Not shipped.                                                                                  |
| `abx rm`                                                                             | Shipped, with a safety check for unlanded commits. See [git-workflow.md](../git-workflow.md). |

A small macOS app (Electron) for looking after boxes: see every box and what it's doing, read its
configuration, watch network denials as they happen, review what the agent changed, and stop,
remove or land boxes. It is a window onto the `abx` CLI, not a second implementation: every
fact it shows comes from `abx ... --json`, and every action it takes is an `abx` command. The
guard rails in [reference.md](../reference.md) (locks, the lose-nothing checks on `rm`, config
trust, the network refusals, the review list of paths that run on the Mac) apply to the app
because the app has no other way to do anything.

The terminal stays the place where agents run. The app opens sessions in Ghostty; it doesn't try
to host Claude Code in a web view in v1 (section 8, question 1).

## 1. The screens

```text
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ agent-box                                  3 running · 1.2 GB · 5 denials   ⚙  doctor │
├───────────────────┬──────────────────────────────────────────────────────────────────┤
│ frontier          │ fix-auth                       running · claude (detached)        │
│ ● fix-auth     3↑ │ [Overview] [Changes 7] [Network 2] [Sessions] [Config]            │
│ ● try-zod-4    0↑ │                                                                   │
│ ○ spike           │  branch agent/fix-auth · 3 commits · 2 uncommitted paths          │
│ ◌ docs-pass  inc. │  base main @ 3f2a1c9 · template frontier-7c1e (claude 2.1.331)    │
│                   │  memory 410 MB · cpus 6 · docker on · live off                   │
│ agent-box         │  ports  3001 → 127.0.0.1:3001  ·  5173 → 127.0.0.1:5173           │
│ ○ cli-spike       │                                                                   │
│                   │  [Open in Ghostty] [Open in editor] [Stop] [Land…] [Remove…]       │
├───────────────────┴──────────────────────────────────────────────────────────────────┤
│ images: base-41c9 (current) · frontier-7c1e · rebuild running: claude 2.1.340         │
└──────────────────────────────────────────────────────────────────────────────────────┘
● running  ○ stopped  ◌ incomplete (creation didn't finish)   3↑ commits ahead of base
```

### Box list (left)

Grouped by repo, the same data as `abx ls --all --json`: state (running, stopped, incomplete),
commits ahead, uncommitted paths, sessions and whether a client is attached, new denials since you
last looked, memory, live mode, and marks for "looks landed" and "untouched for 14 days". The
title bar sums running boxes, memory and unseen denials. Selecting a box opens its detail view.

### Overview

Branch, base, commits ahead, uncommitted paths, template and agent versions, resources, Docker,
live mode and its conflicts, open port forwards (each one a link that opens
`http://127.0.0.1:<port>` in the browser), pending changes waiting for a restart, and the actions
(section 2). An incomplete box shows only "finish creating" and "remove".

### Changes

What the agent did, from the same fetch `abx diff` does:

- the commits since the base, newest first, with subject, author time and files;
- the uncommitted work in the box as a separate "not committed" group (the WIP snapshot);
- a file list with additions and deletions; selecting a file shows its diff (unified or side by
  side), read-only;
- at the top, highlighted, the **review list**: changed paths that run code on the Mac or in CI
  (hooks and their configs, `.abx/`, agent config, `package.json` scripts, workflows, and the rest
  of the list in cli-design.md section 5), and any git-directory layout the box created. These are
  the files to read before landing.

The diff is fetched on demand when the tab opens, and again with a refresh button; the app never
fetches in the background (a fetch takes the box lock and starts the VM if it's stopped).

### Network

- Mode (default, open, off) and the allowlist, each entry with where it came from (profile,
  preset, repo config, box, user config).
- Denials, live: a table that `abx net log -f --json` feeds while the tab is open, with host,
  operation, count and last seen, grouped by host, and a banner when smolvm's window dropped
  events ("some denials were missed").
- An **Allow** button per denied host that runs `abx net allow` for it. It shows the same choice
  the CLI asks for when the box has running sessions (restart now and resume them, or apply at the
  next stop), and the CLI's refusals (wildcards on public suffixes, names that resolve to private
  addresses) appear as the error they are, with no way around them.
- Pending allowlist changes and "apply now" (a restart).

### Sessions

Each session in the box: name, agent, attached or detached, conversation id, started at. Actions:
**Open in Ghostty** (a new window running `abx <agent> <box> -s <session>`), **New session…**
(agent and name), and **End session** (asks first).

### Config

The effective configuration of the box, read-only, with the source of each value: resources,
Docker, ports, network, env (values shown, since `.abx/` and user config hold no secrets by
design), agent profiles and their auth mode (the mode only, never a secret; the app has no way to
read one), credential bindings by name and host, the template and what's in it, and the repo's
`.abx/` approval state. If the repo's `.abx/` has an unapproved change, the tab shows the
difference and an **Approve…** button that opens a terminal running the CLI's own approval
prompt: approval stays an interactive answer in the CLI (cli-design.md 4.2), never a click in
the app.

### Images and doctor

An images view (`abx image ls --json`): templates, their agent versions, which boxes use them, a
background rebuild in progress or failed with its log, and **Prune**. A doctor view
(`abx doctor --json`) lists problems with the CLI's own fix hints; **Fix** runs
`abx doctor --fix`, which never deletes a VM.

## 2. Actions and their safety

Every action is an `abx` command. Destructive ones first ask the CLI what they would do
(`--dry-run --json`, section 3), show that, and only then run the real command with the flags that
answer the CLI's question. The app adds no shortcuts the CLI doesn't have.

| Action          | Command                                                                | Confirmation in the app                                                                                                                                                                                                                                            |
| --------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open in Ghostty | `abx claude <box>` in a new Ghostty window                             | none                                                                                                                                                                                                                                                               |
| Open in editor  | `abx live <box>` if needed, then the editor on `abx live <box> --path` | turning live mode on is stated                                                                                                                                                                                                                                     |
| Start / Stop    | `abx stop <box>` (start is implicit in other commands)                 | stop asks when sessions are running                                                                                                                                                                                                                                |
| Remove          | `abx rm <box> --dry-run --json`, then `abx rm <box> --yes`             | shows what rm will keep (`agent/<box>` if unmerged). If rm refuses (uncommitted work, stash, detached work, unsynced live edits), the refusal is shown with its reasons and two buttons: **Keep work and remove** (`--keep-wip` where it applies) and **Discard…** |
| Discard         | `abx rm <box> --discard --yes`                                         | a separate dialog listing the commits, uncommitted paths and host-only live edits that will be lost, and you type the box name to confirm                                                                                                                          |
| Land            | `abx land <box> --dry-run --json`, then `abx land <box> --yes`         | shows the commits, the result (fast-forward, replayed, or landed as uncommitted changes) and the review list; when the review list isn't empty, each path has to be ticked as read before **Land** is enabled. Conflicts (exit 67) are shown with their paths      |
| Allow a host    | `abx net <box> allow <host> --now` or `--later`                        | the restart choice (Network, section 1)                                                                                                                                                                                                                            |
| Forward a port  | `abx ports <box> <port>`                                               | none                                                                                                                                                                                                                                                               |
| Rebuild images  | `abx image build --refresh`                                            | none                                                                                                                                                                                                                                                               |

Errors come from the CLI's JSON error object (`code`, `message`, `hint`) and its exit code; "box
busy" (exit 75) is shown as "another `abx` command is working on this box" with a retry, never
retried silently in a loop.

What the app doesn't do in v1: create boxes (that's `abx claude <name>` in a terminal, where the
agent then runs), approve `.abx/` changes, change auth, push, or anything the CLI refuses.

## 3. What the CLI needs for this

The app relies on these CLI additions; they belong in cli-design.md as well, and they're useful
for scripts on their own:

| Addition                                                | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `abx events --json`                                     | One long-running process that streams box changes as newline-delimited JSON (box created, started, stopped, removed, commits fetched, session started or ended, new denials, live conflicts, image rebuild progress). Without it the app would poll `ls`, which costs one `exec` per running box. It reads agent-box's own state and smolvm's machine list; it never starts a VM, never takes a box lock, and only `exec`s into a box for the cheap checks `ls` already does, at most every 10 s |
| `--dry-run --json` on `rm`, `land`, `net allow`, `stop` | What the command would do and what it would refuse, without doing it, so the app can show the CLI's own numbers in its confirmation. The real command re-checks everything under the lock; the dry run is advice, not a promise                                                                                                                                                                                                                                                                  |
| `abx diff <box> --json`                                 | Commits, files with stats, the review list and per-file patches (or `--json --files-only` plus `abx diff <box> --json -- <path>` per file, for large changes)                                                                                                                                                                                                                                                                                                                                    |
| `abx ls <box> --json` with the effective config         | Each setting with its value and source, credential bindings by name and host, `.abx/` approval state                                                                                                                                                                                                                                                                                                                                                                                             |
| `abx net <box> log -f --json`                           | Already planned; events as JSON lines, including the "missed" marker                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `abx version --json`                                    | CLI version and the JSON schema version; the app refuses to run against an incompatible CLI and says which version it needs                                                                                                                                                                                                                                                                                                                                                                      |

## 4. Architecture

```text
 Electron main process (Node)                          renderer (sandboxed web view)
 ┌───────────────────────────────────────────┐        ┌─────────────────────────────┐
 │ CliService: spawn `abx` with an argument  │  IPC   │ React UI                     │
 │ array (never a shell), parse --json,      │◄──────►│ only typed, allowlisted      │
 │ validate with a schema, map exit codes    │        │ calls: listBoxes, getDiff,   │
 │ EventsService: one `abx events` process,  │        │ removeBox(dryRun), ...       │
 │ restarted with backoff if it exits        │        └─────────────────────────────┘
 │ Launcher: Ghostty, editor, browser        │
 └──────────────┬────────────────────────────┘
                │ argv + --json
                ▼
             abx CLI  ──►  smolvm, git, Keychain, mutagen (as in cli-design.md)
```

- **The CLI is the only backend.** The app finds `abx` on `PATH` or at a configured path, checks
  `abx version --json`, and talks to nothing else. It holds no state of its own beyond window
  layout and which denials you've seen.
- **Main process:** TypeScript with Effect, like the CLI, so the JSON schemas can be shared from
  one package (`@agent-box/contract`) and both sides validate the same shapes. Commands run with
  `child_process.spawn(abxPath, args)`: an argument array, never a shell string, so a box or host
  name can't become shell syntax.
- **Renderer:** React + Vite. It has no Node access and can only call a fixed list of typed IPC
  functions; it can't ask the main process to run an arbitrary `abx` command, let alone any other
  program.
- **Packaging:** one signed and notarised `.app`; the CLI is installed separately (or bundled and
  linked onto `PATH` on first run, decided at A3).

## 5. Security

The app is a Mac process that displays data a box controls: host names it resolved, file names,
commit messages, diffs. It treats all of it as untrusted text.

- **Electron settings:** `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`,
  no `webview` tag, no remote content, a strict Content Security Policy (`default-src 'self'`, no
  inline scripts), `will-navigate` and `setWindowOpenHandler` deny everything, so nothing a box
  writes can navigate the window or open one.
- **Rendering:** box-controlled strings are rendered as text, never as HTML or Markdown; the diff
  viewer highlights syntax by tokenising text, never by injecting HTML. Commit messages with
  links aren't linkified.
- **Opening things:** the only URLs the app opens are `http://127.0.0.1:<port>` for forwards it
  read from `abx`, and only through `shell.openExternal` after checking the scheme, host and port.
  It never opens a path or URL taken from box content. "Open in editor" opens the live worktree
  path that `abx live --path` returns, and only if it's under `~/.agent-box/worktrees/`.
- **No secrets:** the CLI's JSON never contains secret values, and the app has no Keychain access.
- **No new powers:** the IPC list contains exactly the actions in section 2; the app can't do
  anything the CLI would refuse, and it can't skip a CLI confirmation except by passing the flag
  that answers it after showing its own.

## 6. Notifications and the menu bar

A menu bar item with the number of running boxes and their memory, and a short list: each box,
its state and new denials, with Open, Stop and Show. macOS notifications, each off by default per
kind: new denials in a box with a detached session ("fix-auth: 3 hosts denied; the agent may be
stuck"), a session that ended, a failed template rebuild, a box idle-stopped. The notification
text uses the box name and counts only, not box-controlled strings.

The app keeps running in the menu bar when its window is closed, so `abx events` keeps feeding
it; quitting the app ends that process. Nothing about boxes depends on the app running.

## 7. Build order

Each step is usable on its own and needs the CLI milestones named.

| #   | Step                                                                                                                  | You can                                                 | Needs CLI           |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------- |
| A0  | Contract package and `abx events`, `--dry-run`, `diff --json`, `version --json` in the CLI                            | Script against the same JSON the app will use           | M2, M4              |
| A1  | Read-only app: box list, overview, config, network (live denials), changes and diff viewer, images, doctor            | See everything without a terminal                       | A0                  |
| A2  | Actions: open in Ghostty and editor, stop, remove and discard with their dialogs, allow a host, ports, rebuild, prune | Look after boxes from the window                        | A1                  |
| A3  | Land with the review checklist; menu bar and notifications; packaging and signing                                     | Review and land from the app; know when a box needs you | A2, CLI M6 for live |
| A4  | Later, if wanted: an embedded terminal (section 8), creating boxes from the app, approving `.abx/` in a native dialog |                                                         |                     |

Tests: the main process is tested against a fake `abx` that replays recorded JSON (including
error codes, exit 75 and refusals); a set of hostile fixtures (escape sequences and HTML in host
names, file names and commit subjects; `javascript:` and `file:` links in commit messages; a
denial for `127.0.0.1`) must render as plain text and open nothing; end-to-end tests run the real
CLI against throwaway boxes.

## 8. Open questions

1. **Embedded terminal.** An xterm.js pane driven by `node-pty` running `abx claude <box>` would
   work with the CLI's execve handoff (the pty is a real terminal, so resize reaches dtach), but
   it duplicates Ghostty, has its own terminfo (`xterm-256color`), and puts a web renderer between
   you and the agent. v1 opens Ghostty; revisit if switching windows is a real cost.
2. **Electron versus a native app.** Electron is chosen for speed of building with the same
   TypeScript and schemas as the CLI. It costs ~150 MB of memory while open; the menu bar part
   could later become a small native helper if that matters.
3. **Approving `.abx/` in the app.** Keeping approval in the CLI's interactive prompt is the
   safe default. A native dialog that shows the full difference would be as safe if it can't be
   triggered by anything but a click; decide after A2.
4. **Several Macs or remote boxes.** Out of scope: boxes are local smolvm machines.
