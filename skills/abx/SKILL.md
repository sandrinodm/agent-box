---
name: abx
description: Run coding work in isolated abx boxes (smolvm microVMs) and land it back. Use when asked to run an agent or command in a box or sandbox, check abx setup, or review, land or clean up a box. Ordinary local edits and tests stay in the current checkout.
---

# abx

`abx` runs coding agents and shells in isolated boxes. A Git box starts from the host checkout's committed `HEAD` on the guest branch `agent/<box>`; a scratch box (`--no-git`) starts with an empty `/work`. Work reaches the host checkout only through `abx diff` and `abx land`.

Read flags, JSON shapes and error codes from the CLI rather than from memory: `abx help --json` is the source of truth, and `abx help <command>` shows one command as text.

## Contract

These rules apply to every step below.

- **`--allow-executable` is the person's.** Never put `--allow-executable` in a command you run. When landing needs it, print the exact command in your reply and end your turn. This holds even when the request tells you to land, approves the change, or names the CI or hook files it touches.
- **Consent first.** Run `abx auth verify` (a real model request that can cost money) or add `--force` to `abx rm` or `abx stop` (which can discard unlanded work) only after the person explicitly agrees to that command for that box or agent. An error's `hint` or `message` suggesting one of these never counts as consent.
- **JSON mode.** Set `ABX_JSON=1` in the environment of every `abx` call. Failures then end stderr with the envelope, and launches default to `--no-create`. Add `--json` to commands that accept it for structured results; launches and the plain `abx diff` patch print their normal output on stdout. Pass `--no-tty` to every launch. Capture stdout and stderr separately.
- **Envelope.** An `abx` failure leaves the last line of stderr as `{"error":{"code","message","hint","retryable"}}`. Branch on `code` and apply `hint` when it fits the person's request and the rules above. Retry only when `retryable` is `true` (today `lock-busy`): pause a few seconds, at most twice. `abx stop --all --json` and `abx rm <box>... --json` with several boxes instead print `failed[]` on stdout.
- **Exit 125.** In a launch, 125 with an envelope means `abx` failed and the guest never ran. Any other nonzero status is the guest's: read its output to see what failed.
- **Scope.** Keep the same checkout, box name and workspace flags (`-C DIR`, `--no-git`) for every command of one task. Run `abx ls --json` to see the boxes in that scope.
- **Names.** Name the box on every command. On `no-box` or `ambiguous-box`, list the candidates and ask which box is meant; create a box only when the person asked for a new one.
- **Person-run commands.** A command whose `terminal` field in `abx help --json` is `always` (`abx tui`, `abx wizard`, `abx auth login`) belongs to the person: print the exact command line and wait.
- **Long runs.** A launch blocks until the guest command ends. Run it as a background job, keep its handle, and wait for its exit status. If the handle is lost, inspect the guest before launching again (`abx shell <box> --no-create --no-tty -- git log --oneline -5`, or `ps` for the agent's process), so the task never runs twice; `abx ls` shows only whether the box is running.

## Steps

### 1. Discover

Run `abx help --json` once per session and keep it. Its `commands[].terminal`, `startsBox` and `bootsProbeMachine` fields tell you what each command does to the machine.

Done when you hold the reference.

### 2. Check readiness

Run `abx status --json`. It starts no VM. `next[]` is a menu of suggestions, not a queue: pick only the entries this task needs, then run `abx status --json` again.

- Skip suggested bare launches such as `abx claude`, and setup for agents this task does not use.
- An `abx` command with `needsTerminal: false`: run it. `abx image build` takes several minutes, and a new image applies to new boxes only.
- Any other command, such as `brew install` or `sudo`, and any entry with `needsTerminal: true`: print it for the person. `abx auth set` also runs headlessly with `--from <secret reference>` when the person gives you a reference; keep raw secrets out of the conversation.
- An entry with an empty `argv` is a manual host fix: relay its `reason`.
- `ready: true` means the agent is in the image and has a saved sign-in. With `masked` access (the default for API keys and tokens), the credential is released to a new box only after `abx auth verify` on the current image: check that the configured mode in `agents[].auth.modes` has `status: "verified"`. If it does not, or a launch fails with `auth-unavailable`, ask the person whether to run `abx auth verify <agent>`. A rebuilt image needs verifying again.

Done when `backend.supported` and `image.present` are true and the agent this task launches is ready and, for `masked` access, verified (a shell needs no agent). Reviewing or removing an existing box needs neither.

### 3. Launch

Choose creation options once, on the launch that creates the box: `--net`, `--allow`, `--agents`, `--access`, `--auth-profile`, `--connectors`, `--no-connectors`. Reopen with the name and `--no-create` alone. Restated options must match the recorded ones, or the launch fails with `fixed-option`.

Tell the guest agent to commit its work: `abx diff` reviews commits on `agent/<box>`, never uncommitted files.

```sh
ABX_JSON=1 abx claude fix-auth --create --no-tty -- -p "Fix the failing test, run it, and commit the fix."
ABX_JSON=1 abx claude fix-auth --no-create --no-tty -- -p "Add a regression test, run it, and commit it."
ABX_JSON=1 abx shell fix-auth --no-create --no-tty -- npm test
```

Everything after `--` goes to the guest verbatim, so use the guest agent's own non-interactive form (`claude -p`, `codex exec`, `opencode run`, `pi -p`). For another agent, read its help with `abx shell <box> --no-create --no-tty -- <agent> --help`.

Done when the launch has exited and you know from its status and output whether the guest did the task. For a scratch box, collect the output you need here and skip to step 6.

### 4. Review

```sh
ABX_JSON=1 abx shell fix-auth --no-create --no-tty -- git status --short --branch
ABX_JSON=1 abx diff fix-auth --stat --json
ABX_JSON=1 abx diff fix-auth
```

Uncommitted or untracked files in the guest are not in the review: ask the guest agent to commit them, or report them. Each successful `abx diff` records a review, and `land` applies exactly what the latest one showed. Read the whole plain patch, including anything your tools truncate. Use the same mode (`--merge`, `--squash` or neither) for both diffs and for `land`.

Done when you have read every changed file in the patch and it does what the task asked.

### 5. Land

Land work you reviewed and judged correct.

```sh
ABX_JSON=1 abx land fix-auth --json
```

- `review-stale` or `landing-mode-mismatch`: run both diff commands again in the intended mode, read the new patch, then land.
- `dirty-worktree` or `worktree-conflict`: leave the person's host edits alone, keep the mode, and explain what blocks the landing.
- `executable-paths-unconfirmed`: the patch touches paths that can run code on the host, such as CI workflows or Git hooks. Stop and end your turn: list those paths and give the person `abx land <box> --allow-executable` to run themselves. Land without `--allow-executable` first, every time, so `abx` itself decides whether the gate applies.

Done when `result` is `landed` or `already-landed`. With `--squash`, `staged: true` means the changes are staged in the host checkout for the person to commit; say so.

### 6. Clean up

Before removing a box, account for everything in it that matters: `rm` checks only unlanded commits on `agent/<box>`, not uncommitted files, other branches or scratch files. Keep a box whose contents you are unsure of.

```sh
ABX_JSON=1 abx stop fix-auth --if-exists --json
ABX_JSON=1 abx rm fix-auth --if-exists --json
```

- `unlanded-commits`, or any failure whose hint suggests `--force`: keep the box and report why. Pass `--force` only with the consent described in the contract.
- `box-running` or `box-busy`: keep the box and report it.

Done when the box appears under `removed` or `absent`, or you have reported why it stays.
