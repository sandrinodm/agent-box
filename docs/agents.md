# Driving abx from an agent

How a script or a coding agent runs `abx` without a person at the terminal. The commands and shapes are in [reference.md](reference.md); this page says which to use and in what order.

## Discover

`abx help --json` prints the whole command reference: usage lines, options, notes, the shape of each command's `--json` output, the error codes and the environment variables. `abx help <command>` prints the same for one command as text. Read the reference once per session. It has a `schemaVersion`, currently 5.

Two fields tell a caller what a command does to the machine:

- `terminal` is `never`, `always` or `unless <condition>`. Do not call a command whose value is `always` (`abx tui`, `abx wizard`, `abx auth login`) without a terminal. It fails with `needs-terminal`.
- `startsBox: true` marks commands that can start the box's VM: launches, `diff`, `land` and `rm`. They can take several seconds and can fail on the box's state. `bootsProbeMachine` marks `abx auth verify`, which also makes a real model request.

## Check readiness

```sh
abx status --json
```

It starts no VM and writes nothing. Check `backend.supported`, `image.present` and, for the agent you want, `agents[].ready` (in the image and signed in). `next` lists the steps to run in order, each with a complete `argv` (no placeholders), a `reason` and `needsTerminal`. An entry with `needsTerminal: true` needs a person, for example `abx auth set claude`, which prompts for the key. Give the agent's key with `--from <secret reference>` to do it without a terminal; see [authentication.md](authentication.md).

`abx image build` has no terminal requirement. It takes several minutes, and with stderr not a terminal it prints one `abx: <step>` line per step.

## Name the box and refuse to create by accident

Without a box name, a launch reopens the only box, fails when there are several, or creates one. In automation, always pass the name and `--no-create`, so a typo fails with `no-box` instead of building a new VM. Setting `ABX_JSON=1` in the environment makes `--no-create` the default; pass `--create` to a launch that should create the box.

Creation options are accepted for an existing box when `--net`, `--agents`, `--access` and `--auth-profile` repeat its recorded values and every `--allow` host is already allowed; otherwise they fail with `fixed-option`. So this one command creates the box the first time and reopens it later:

```sh
abx claude fix-auth --create --net restricted --allow registry.npmjs.org --no-tty -- -p "..."
```

Boxes belong to a Git checkout or to the exact scratch directory. Run from the checkout, or pass `-C DIR`.

## Run a task headless

```sh
abx claude fix-auth --no-create --no-tty -- -p "fix the failing test"
abx shell fix-auth --no-create -- npm test
```

Everything after `--` goes to the guest verbatim. A launch without a terminal is one-shot: `abx` waits and exits with the guest command's status, or 128 plus the signal number if it was killed.

**In a one-shot launch, exit 125 means `abx` failed**, with any code, including a usage error. Any other status is the guest command's. Check 125 first, then read the envelope. Other commands exit 0, 1 or 2, and on Linux a host-policy refusal (such as running as root) also exits 125. See [reference.md](reference.md#exit-codes).

There is no detached start. A one-shot launch runs in the foreground until the command ends, so run it as a background job of your own if you need to do something meanwhile. Sessions that a person started interactively appear in `abx ls --sessions --json`.

## Read failures

With `--json` among the arguments, or `ABX_JSON=1`, a failure leaves stdout empty and the last line of stderr is:

```json
{ "error": { "code": "no-box", "message": "...", "hint": "...", "retryable": false } }
```

Branch on `code`. `hint` is the next command when `abx` knows one. The codes are in [reference.md](reference.md#error-codes) and [troubleshooting.md](troubleshooting.md#error-codes). Progress and notices can come before the envelope.

`lock-busy` is the only retryable code. Locks never wait: when another `abx` command holds a box, it fails at once. Retry after a short pause, a few times. A command that touches several boxes (`rm a b`, `stop --all`) can instead exit 1 with a result on stdout and the failures in `failed[]`, each with its own error object and no envelope.

## Repeat safely

| Command                                             | Repeat behavior                                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `abx rm <box> --if-exists --json`                   | A box that is gone is listed under `absent`; exit 0.                                                      |
| `abx stop <box> --if-exists --json`                 | A stopped box is `already-stopped`, a missing one `absent`; exit 0.                                       |
| `abx land <box> --json`                             | When the guest tip, checkout, mode, and applied result still match, `result` is `already-landed`; exit 0. |
| `abx image build --json`                            | `reused: true` when an intact image with the same agents exists.                                          |
| `abx claude <box> --create <same creation options>` | Reopens the box. Different options fail with `fixed-option`.                                              |

`rm` refuses a running box and a Git box with unlanded commits (`box-running`, `unlanded-commits`). `--force` overrides both and discards the commits. Do not pass it unless the work is meant to be thrown away.

## Review and land

```sh
abx diff fix-auth --stat --json
abx diff fix-auth > review.patch
abx land fix-auth --json
```

Both commands need the same mode (`--merge`, `--squash` or neither). `diff --stat --json` records the review as well, so `land` works after it. If either side moved since the review, `land` fails with `review-stale`; run `diff` again. `land` refuses execution-sensitive paths with `executable-paths-unconfirmed` until a person has read them and the call repeats with `--allow-executable`. Both commands fail with `not-git` for a scratch box.

## Streams

Results and JSON go to stdout. Progress, notices and errors go to stderr. Plain `ls` and `net` output without a terminal is tab-separated with fixed columns, but prefer `--json`.
