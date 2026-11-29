# Durable agent tasks

**Status: proposal.** A task gives a parent agent one assignment it can submit, leave, and inspect later. The box holds the working files. The task holds the prompt, execution identity, output, and outcome. Several successive tasks can use the same box.

**Disconnect guarantee.** After the host acknowledges a task, closing the caller leaves the worker running. Reopening the CLI with the same workspace and request key finds the original assignment. If the Mac itself fails, Agent Box recovers the evidence it can verify and exposes uncertainty about anything that may already have executed.

| Capability                                                          | Status                                            |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| Run an agent headlessly in a named box and wait for its process     | Available. [Agent automation guide](../agents.md) |
| Detach and reattach an interactive terminal session                 | Available. [CLI reference](../reference.md)       |
| Submit a durable assignment, look up its result, or cancel it by ID | Proposed here under `abx task`.                   |

## A parent agent's workflow

From a Git checkout, a parent asks Codex to write a test. It grants Claude access to the same box so Claude can review the actual edits. Each command below uses the proposed interface.

```sh
abx task start codex --box empty-list --create --agents claude \
  --request-id empty-list-test-1 --json \
  'Add a regression test for listing boxes in an empty workspace. Run it and leave the edits in /work.'
```

The host acknowledges submission as soon as it has saved the assignment and handed it to a detached worker. VM startup and the model call can happen after the reply.

```json
{
  "schemaVersion": 1,
  "id": "594f2162-6a7b-4acb-9d11-420d632a6743",
  "agent": "codex",
  "box": "empty-list",
  "state": "queued",
  "reused": false
}
```

Suppose SSH drops before the parent sees that response. From a new session on the same Mac, under the same user and `ABX_HOME`, it can look up the exact request and wait for the result. If lookup returns an empty list, repeat the original keyed submission. Concurrent originals and retries converge on one ID.

```sh
abx task ls --request-id empty-list-test-1 --json
abx task result 594f2162-6a7b-4acb-9d11-420d632a6743 --wait --json
```

After reading the result, the parent starts Claude in the existing box.

```sh
abx task start claude --box empty-list --no-create --request-id empty-list-review-1 \
  'Review the new and modified tests in /work. Would they catch the regression? Report findings and the test command.'
```

Claude sees the files left by Codex. The parent supplies any relevant conclusions from the earlier conversation in the new prompt. To run independent writers in parallel, the parent submits one assignment per box. A fresh Git box sees the source commit captured at submission. For integration, the parent verifies the work, reviews guest commits with `abx diff`, and explicitly lands with `abx land`. Scratch boxes can return answers and retain files on their disk. [Git workflow](../git-workflow.md)

## CLI contract

| Command                                                                                                 | Behavior                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task start AGENT --box NAME [--create\|--no-create] [--agents A,B] [--request-id KEY] [--json] PROMPT` | Submit one noninteractive turn. An explicit box name is required. The default is to require an existing box. `--create` also accepts a matching existing box. `--prompt-stdin` reads the prompt through EOF in place of the positional argument.                                                    |
| `task ls [--box NAME] [--request-id KEY] [--json]`                                                      | List this workspace's tasks, newest first, including terminal tasks. JSON wraps the rows in `{schemaVersion, tasks}`. Each row includes ID, request key when supplied, agent, box name, state, and submission time. Exact key lookup returns zero or one row.                                       |
| `task status ID [--json]`                                                                               | Return the most recent durable state, timestamps, latest bounded activity, and whether recovery is needed. Reads host metadata without starting a VM.                                                                                                                                               |
| `task result ID [--wait] [--wait-timeout SECONDS] [--json]`                                             | Return a snapshot immediately, including available output if the task is still active. With `--wait`, recover the existing attempt if needed and wait for a terminal result. A positive wait timeout returns the latest snapshot with `waitTimedOut: true`. Closing the reader ends only that wait. |
| `task cancel ID [--json]`                                                                               | Record a durable cancellation request and return the current state. Repeat freely. Use `result --wait` for the confirmed outcome.                                                                                                                                                                   |

`-C DIR`, `--no-git`, and `ABX_JSON=1` follow existing workspace and output conventions. Lookups by ID are scoped to the selected workspace even if its folder has moved. Submission accepts the existing creation options for network, allowed hosts, granted agents, access route, and auth profile. Their existing fixed-option checks apply. Prompts are UTF-8, nonempty, and limited initially to 64 KiB. The stdin form accepts multiline text and keeps it out of the submitting process's arguments. It is saved privately for dispatch.

Each command returns 0 when it delivered the requested receipt or snapshot, 1 for an operational CLI error, and 2 for invalid arguments. A successfully retrieved failed task therefore has exit 0 and `state: "failed"`. A parent branches on the task state. JSON command errors use the existing stderr envelope. Worker failures are data on stdout inside the result. A guest exit of 125 is recorded as a guest exit when the guest supervisor observed it. [Existing error conventions](../reference.md#exit-codes)

Task-specific errors include `task-not-found`, `task-request-conflict`, `task-box-busy` (includes the occupying ID), `task-agent-unsupported`, and `task-image-unsupported`. A launch failure after acknowledgement becomes a terminal result with the original cause, such as `policy-mismatch`. If worker startup cannot be confirmed, `start` reports `task-worker-unavailable` with the persisted task ID when known and a hint to retry the same request key. Machine-readable help advertises each subcommand's output, supported task agents, and which operations can wake a box.

### What a result proves

A parent that retrieves the completed Codex example receives a result of this form. The stdout preview is abbreviated here.

```json
{
  "schemaVersion": 1,
  "id": "594f2162-6a7b-4acb-9d11-420d632a6743",
  "agent": "codex",
  "box": "empty-list",
  "state": "succeeded",
  "terminal": true,
  "needsRecovery": false,
  "submittedAt": "2026-11-26T12:00:00Z",
  "startedAt": "2026-11-26T12:00:04Z",
  "finishedAt": "2026-11-26T12:01:18Z",
  "answer": "Added a regression test for the empty workspace. The focused test passed.",
  "providerSessionId": null,
  "exit": { "code": 0, "signal": null },
  "error": null,
  "output": {
    "stdoutBytes": 8102,
    "stderrBytes": 0,
    "stdoutTail": "…turn.completed…",
    "stderrTail": "",
    "partial": false
  }
}
```

`succeeded` requires both a confirmed process exit of zero and the adapter's successful end-of-turn evidence. The answer is the agent's account of its work. The parent can check a test independently with `abx shell`. `answer`, `exit`, provider session ID, and timestamps are nullable until observed. A captured signal and an exit code are mutually exclusive. A failed result includes an error code, origin (`host`, `backend`, `guest`, or `adapter`), and message. An interrupted result can have `exit: null`.

Every result snapshot gives the retained byte count and a UTF-8 preview of the last 4 KiB of each stream, with invalid sequences replaced. `partial` means additional or lost execution output may exist. It is true during execution or after incomplete capture. Preview length alone does not set it. Full retained streams live in the task directory. Human output shows a short summary and the ID, with terminal controls escaped. JSON uses string escaping.

## Execution and ownership

The CLI and runtime use files private to the signed-in Mac user. The proposal needs one detached host worker per active task. Agent Box already starts a copy of its executable in a fresh process session with standard descriptors redirected for credential renewal. Reuse that primitive with a separate internal entry point. A new task worker opens its own files and backend connections. Its parent terminal, shell process group, and SSH connection can all disappear. [Native worker launcher](../../apps/cli/native/host.c) · [Credential worker](../../apps/cli/src/boxes/credentials/schedule-renewal.ts)

| Owner                                  | Responsibility                                                                                                                                                             |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Submitting CLI                         | Validate the request, resolve the workspace, reserve the task, wake the worker, and return the durable ID.                                                                 |
| Detached host worker                   | Own the attempt, prepare the authorized box, dispatch once, collect output, apply cancellation, and publish the result. A replacement worker can recover the same attempt. |
| Guest supervisor supplied by the image | Launch the selected adapter as the existing guest `agent` user in `/work`. Track its descendants, bytes, and exit independently of the host connection.                    |
| Parent agent                           | Decide what work to delegate, inspect success or failure, issue follow-ups, and authorize checkout changes through the existing Git workflow.                              |

```mermaid
sequenceDiagram
    participant P as Parent agent
    participant H as Mac CLI and task store
    participant W as Detached Mac worker
    participant G as Guest supervisor and agent
    P->>H: Submit assignment and request key
    H->>H: Save task and reserve box
    H->>W: Wake owner
    W-->>H: Acknowledge ownership
    H-->>P: Return task ID
    Note over P: The caller can disconnect here
    W->>G: Start the identified attempt
    G-->>W: Output chunks and final receipt
    W->>H: Save answer and terminal state
    P->>H: Look up task from a new session
    H-->>P: Return saved result
```

### Admission and the lost-reply window

1. Canonicalize the caller's intent. Include agent, box name, prompt bytes, create policy, and explicit creation flags. Sort unordered grant and host sets. Exclude output formatting, request ID, current HEAD, and changing machine state. Keep a digest of this representation.
2. Under a short workspace admission lock, look up `(workspaceId, requestId)` **before** checking current box state. The same key and digest return the original ID and current state, even after the task finished or the box was archived. A different digest produces `task-request-conflict`. Without a key, each submission is a new assignment. Keys are 1–128 printable ASCII letters, digits, dots, underscores, or hyphens.
3. For a new assignment, take the existing box-name lock, check its task reservation, and run metadata preflight. Bind an existing box by UUID. For creation, reserve a new box UUID, the template identity, and the selected checkout's Git base and source ref, or record a scratch base. Persist the private request and initial record together by staging a task directory and durably renaming it into place. Release both locks. The published record is the reservation. Recoverable preparation uses the reserved UUID. A changed or missing source must never silently seed newer code.
4. Wake a detached worker. It acquires a kernel ownership lock for its lifetime, increments the owner generation, and durably acknowledges it is ready. Return the ID when the generation is acknowledged with the lock held, or a terminal result exists. If the lock is free, a caller can wake a replacement. Distinguish genuine lock contention from an I/O or permissions error. Ownership can still be lost after acknowledgement. A caller whose connection fails between reservation and wake-up can safely repeat the keyed request.
5. The owner prepares the authorized box through the regular lifecycle. Before dispatch it retakes the box-name lock and rechecks the owner generation, reservation, UUID, cancel intent, and any force-operation barrier. Under that lock it saves a unique attempt token, guest boot ID, and durable `dispatching` phase. It then releases the lock and invokes the guest supervisor. All later calls use the same workspace, box UUID, task ID, and token. Record the selected adapter version and backend state location. Verify identity, mounts, network policy, and credentials before releasing a prompt. A different box UUID fails the request.

Acknowledgement promises durable local ownership. It cannot promise how many remote operations a provider performed before a disconnect. A repeated submission with the same request key retrieves one local assignment. A deliberate second model turn uses a new task and a new key.

### Guest execution

The host invokes a small, versioned helper over the existing smolvm exec channel. Its fixed operations are start, inspect, read a bounded chunk, and cancel. A start carries a length-delimited request on stdin. The helper reads the selected adapter's executable and argument vector without shell interpolation, supplies the prompt as input, and closes stdin. It redirects the worker's output to its own capture pipes and detaches from the exec connection before returning a receipt. The host can reconnect to these operations through the verified box at any time.

The helper creates a root-owned attempt directory under a private root-owned `/var/lib` directory on the guest disk. The helper checks the expected guest boot ID, then durably claims the task ID and token. Duplicate starts for that token return the existing receipt or state. A different token for the claimed task is rejected. Only the helper handles privileged files and scope membership. The agent process drops supplementary groups, elevated IDs and capabilities before running any adapter or workspace code. If the helper dies between claiming and spawning, recovery inspects the claim and process scope. An ambiguous claim ends as interrupted once quiescence is established.

The proposed process scope is a dedicated Linux cgroup v2 subtree per attempt. Keep the supervisor outside it. Under the attempt lock, recheck that the token is open, create the child already in its scope, and record the launch. Child creation must be atomic with scope placement, or use a blocked child that exits on loss of the supervisor's release pipe before executing agent code. Recovery takes the same lock before closing the token and inspecting the scope. A paused launcher must revalidate closure before it may spawn. Deny the agent write access to cgroup membership and supervisor files. [Kernel cgroup interface](https://docs.kernel.org/admin-guide/cgroup-v2.html)

The helper drains both streams concurrently, records the primary child's exit, and quiesces any remaining descendants at turn end. Once the subtree is empty, sync the guest capture files, write and sync the terminal receipt with the final byte counts, rename it into place, and sync its directory. The host checks identity, lengths, and exit evidence before accepting a complete result. The pinned guest's writable cgroup support and detached helper lifetime need real-VM verification before advertising task support. Older images can continue serving existing foreground launches.

### Provider adapters

Add an optional task capability to the existing agent adapter contract. It builds a headless invocation for a prompt on stdin and incrementally decodes the pinned CLI's output into activity, final answer, provider session ID when available, and turn outcome. Reuse normal authentication setup and launch flags. The provider's auth probe has its own tool restrictions and short test prompt. [Adapter contract](../../packages/agent-api/src/contract.ts)

Start with Codex and Claude Code. For Codex, consume `exec --json` events and select the final assistant message of the completed turn. In a scratch box the adapter adds `--skip-git-repo-check`. For Claude, consume print-mode streaming JSON with verbose output and the final result event. Parse records across arbitrary byte boundaries. A provider error event, malformed required result, or a zero exit without a completed turn yields a failed result. Preserve diagnostic output. Expose the other adapters when their pinned versions pass the same contract tests. A task always starts a fresh turn in this design. Record a provider session ID as optional evidence for a future conversation-resume feature. [Codex parser precedent](../../packages/agent-codex/src/auth-probe.ts) · [Claude parser precedent](../../packages/agent-claude/src/auth-probe.ts)

## State, recovery, and cancellation

| Public state                                      | Meaning and allowed next states                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`                                          | The request is durable. Preparation or dispatch may be underway. Advances to running, cancelling, cancelled, failed, or interrupted.                        |
| `running`                                         | The guest confirmed the attempt started. Advances to succeeded, failed, cancelling, or interrupted.                                                         |
| `cancelling`                                      | A stop request is durable. It can end as cancelled, as the natural result if completion won the race, or as interrupted if the outcome cannot be recovered. |
| `succeeded`, `failed`, `cancelled`, `interrupted` | Terminal outcomes. Later reads and cancellation requests return the same outcome.                                                                           |

Store internal phase separately so a replacement can distinguish work that was never dispatched from work that might have run. A short run may reach a terminal receipt before the first observer polls it. Apply the observed start and finish in order. A lost owner or unreachable backend sets `needsRecovery` alongside the last confirmed state. Clock time and missing heartbeats alone cannot prove termination.

| Failure or race                                        | What the caller observes and what the host does                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSH disconnects or the parent process exits            | The detached worker continues. Another caller reads by ID. Closing `result --wait` sends no signal to the worker.                                                                                                                                                                                         |
| CLI dies before the record is published                | There is no accepted assignment. Replay the same key. An incomplete staging directory cannot dispatch work.                                                                                                                                                                                               |
| CLI dies after publication, before acknowledgement     | Lookup or replay finds the same ID. A replacement may take ownership if the lock is free.                                                                                                                                                                                                                 |
| Host worker dies before saving dispatch intent         | A replacement may finish preparation and dispatch. It first checks for cancellation and revalidates the bound box.                                                                                                                                                                                        |
| Worker dies during dispatch or while collecting output | Probe the exact attempt. A live guest attempt can be observed again. A terminal receipt can be imported. If the old dispatch might still arrive, fence it before releasing the box. Never replay an ambiguous model turn.                                                                                 |
| Mac sleeps, logs out, or reboots                       | Stored records survive. On reconnect, inspect the original box and attempt. Import a surviving receipt, rejoin a surviving worker, or record `interrupted` when the old execution is fenced and its outcome is unavailable. A transient backend outage keeps the reservation and exposes `needsRecovery`. |
| Host dies halfway through publishing a result          | Recover using final offsets and the receipt. Publish one terminal record. A previously published terminal result wins.                                                                                                                                                                                    |
| Box was force-removed or recreated                     | Match the recorded UUID and backend location. Use any already saved host result. A confirmed removal with incomplete evidence yields `interrupted` and partial output.                                                                                                                                    |

Recovery is demand-driven. A repeated `start` with the same key, `result --wait`, or `cancel` can wake a replacement. An existing waiter periodically rechecks the terminal revision and ownership lock with bounded backoff. If the owner dies midway through the wait, the waiter wakes a replacement and continues. Plain `ls`, `status`, and `result` are host-only snapshots. The recovery worker may reopen the recorded box to inspect evidence once identity and policy are verified and any force operation has finished. A changed guest boot invalidates old process identities and old start messages. A stale PID, an empty transcript, or a transport error cannot authorize another launch. If the backend is unavailable, a bounded waiter can return and try again.

**Fencing a delayed start.** The guest helper serializes start, inspect-for-recovery, and cancel against the same attempt file. Recovery after uncertain delivery can install a durable closed record for an unseen token under that lock. Any later start carrying the old token is refused. If a claim already exists, the helper inspects the corresponding supervisor and subtree. Keep the box reservation until a terminal receipt, an empty and closed scope, or verified removal proves the old attempt can no longer run.

**Cancellation.** The host serializes a cancel intent with state transitions and wakes the owner. Before dispatch intent, the owner can mark the task cancelled immediately. After dispatch intent, the guest closes the token to future starts. An unseen token can be closed as cancelled without creating a process.

The guest supervisor arbitrates natural exit, cancellation, and overflow under the attempt lock. It first checks whether the primary child has already exited and, if so, durably records its natural exit. Otherwise the first accepted stop cause wins and is synced before signaling. Drain remaining output in either case. For a cancellation, target the child, allow a proposed five-second grace period, then kill the task's cgroup if necessary. Publish `cancelled` only after confirming quiescence for that accepted cause. A late cancellation returns the earlier outcome, even if the receipt was still being flushed. Loss of the VM before a receipt can be recovered yields `interrupted` with partial evidence. A temporary loss of contact keeps `cancelling` and the last observation. Files already written remain in the box.

## Storage and integration with boxes

Each task gets a directory alongside the workspace's box storage.

```text
$ABX_HOME/workspaces/<workspace>/
  tasks/<task-uuid>/
    request.json     immutable intent, request key, digest, prompt, bound target
    state.json       schema version, revision, phase, state, attempt, times, cancel intent
    stdout.log       bounded host copy of provider stdout
    stderr.log       bounded host copy of diagnostics
    result.json      final answer, exit evidence, error and final offsets
```

Host directories are owner-only (0700) and files are 0600. Reuse private-file ownership checks, no-follow reads, atomic rename, and file and directory sync. Persist a state revision after syncing the output bytes covered by its cursors. Recovery truncates an uncommitted host tail or re-reads a missing chunk from the guest by byte offset. Replay the bounded stream to rebuild parser state. Publish and sync `result.json` before publishing terminal state. Readers trust the terminal state revision and its matching result. Task files stay outside every guest mount and outlive box archival. [Private-file primitives](../../apps/cli/src/private-files.ts) · [Workspace layout](../architecture.md)

Proposed initial bounds are 8 MiB stdout, 2 MiB stderr and a 256 KiB final answer per task. The guest supervisor enforces the stream limits locally even throughout a host disconnect. It stops retaining bytes at the limit, drains or discards excess bytes during shutdown, and records overflow as a stop cause. The host independently enforces the same bounds before allocation. Overflow yields `task-output-limit` with partial output when it wins the stop race. A malformed or oversized answer yields an adapter error. Treat answers, events, paths in output, and session IDs as guest data. Only host code selects paths, credentials, and landing operations. The task worker inherits the backend selectors and minimal host environment it needs. It resolves credentials through the normal auth path and reports an unavailable noninteractive sign-in as a failure.

Terminal payloads expire 30 days after completion. Once expired, both forms of `result` return `task-result-expired`, even before physical cleanup. On a subsequent mutating task command, atomically publish and sync a tombstone before removing the payload. Preserve ID, request key and digest, agent, workspace and box identities, state, and submission/start/completion times. Interrupted cleanup resumes from the tombstone. Remove prompt, raw streams, answer, and the guest copy when reachable. Retain guest closure evidence while delayed starts are possible. An offline guest copy can persist until its next verified open or box removal. `ls` and `status` continue to resolve a tombstone and mark the result expired. Reusing the original key returns the original ID. Active or unresolved tasks are ineligible for cleanup.

Admission takes the workspace task lock, then the box-name lock. Task transitions and lifecycle checks use the box-name lock for their brief critical sections. A separate per-task ownership lock spans execution. Acquire it nonblockingly outside the short-lock chain. Never hold admission or box locks while waiting for a model turn, a worker acknowledgement, or a cancel confirmation. Existing workspace-marker and registry locks are resolved before admission. The immutable task records and tombstones are the source for request-key lookup. A future index can accelerate their scan.

At most one **managed task** owns a box at a time. A different request targeting an occupied box fails with exit 1 and `task-box-busy`, carrying the occupying ID in the error envelope. A replay of the original key succeeds. Ordinary interactive agents and shells can still inspect or edit the same files. Creation through any entry point must honor an outstanding reservation for a new box UUID. Present the active task ID in box inspection. Normal `stop`, `rm`, and `land` report `task-box-busy` for a reserved box. `diff` keeps its existing snapshot and stale-review semantics. [Box lifecycle](../architecture.md) · [Git review rules](../git-workflow.md)

Forced stop and removal record a durable lifecycle barrier under the box-name lock. Release the lock for guest fencing, result collection, and quiescence checks. All launch and recovery entry points recheck the barrier before starting or reopening that VM. Complete the existing stop/removal and credential-profile procedure under its normal locking rules. Import a confirmed natural or cancelled result when available. Verified deletion alone establishes only that the attempt stopped, so it yields `interrupted` if a terminal receipt is missing. Retrying a force operation resumes its barrier after a crash. Clear it under lock after verifying the final machine/box identity and recording the outcome. If the operation fails before quiescence, preserve the reservation, report the cause, and expose a retry hint.

## Verification before release

| Exercise                                                                                                                                            | Passing observation                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start through a real SSH session, disconnect after the receipt, reconnect with a new process                                                        | The same ID yields a complete result. A counted guest side effect occurs once.                                                                                           |
| Kill the submitter on either side of publication and acknowledgement. Race two callers using the same key                                           | An identical request yields a single ID and at most one dispatch. A changed prompt gets a conflict. A different key targeting an occupied box receives the occupying ID. |
| Kill the host worker before dispatch, during delivery, while copying output, and between result and terminal-state writes. Keep a waiter connected. | The waiter takes over recovery. A late delivery loses to a durable fence. Recovery imports each output byte once or reports a justified interruption.                    |
| Reboot the host during a turn. Simulate backend unavailability and reuse the box name                                                               | Uncertainty is visible while the backend is unreachable. The new box never receives the old prompt or cancellation. A recoverable terminal receipt survives the reboot.  |
| Race cancellation against startup, natural completion, and force-stop. Include a child that forks and starts another session                        | The recorded winner is stable. A cancelled task has an empty process scope. An unrelated shell remains usable after task cancellation.                                   |
| Pause a guest launcher between claim and spawn while cancelling. Pause a prepared host worker while force-removing the box.                         | After the respective barrier closes, resuming either launcher cannot execute new agent code or recreate the removed box.                                                 |
| Remove a completed box and compact an expired result                                                                                                | The host result survives removal until retention expires. Replay still resolves the original ID after compaction.                                                        |
| Exercise pinned adapter output, including fragmented records, provider errors, output overflow, and a clean exit with no final event                | Real completion produces an answer. All incomplete cases expose bounded evidence and a distinct failure.                                                                 |

Use deterministic guest executables and crash injection for the lifecycle tests, then run the SSH, reboot, and cgroup exercises against the compiled Mac CLI and pinned smolvm image. Verify one authenticated turn per supported adapter separately. The critical feasibility checks are whether the guest helper survives the exec transport closing, whether it can contain all task descendants in the pinned kernel, and whether the host can resume byte-range collection after reconnect. These are release criteria for the proposal. Remote parent access through MCP can later reuse the public task contract and the same host ownership.
