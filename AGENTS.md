# Agent Guidelines

## User Documentation

User documentation lives on the orphan `docs-site` branch (worktree `../agent-box-docs`) and is published to https://sandrinodm.github.io/agent-box/. The `main` branch has no `docs/` guides. User-facing behavior changes (commands, flags, errors, defaults, requirements) must be reflected there in a separate commit to `docs-site`.

## Script Management Policy

**Do not write inline shell, Node.js, or awk scripts as TypeScript string arrays or template literals.**

Do not embed `node -e`, `sh -c`, `bash -c`, or multi-line `awk` programs inside `.ts` files, do not share script logic by spreading `string[]` fragments, and do not interpolate TypeScript variables into generated script source text.

`abx` compiles to a single standalone native binary via `scriptc`, which cannot read loose script files from disk at runtime and does not support `Function.prototype.toString()` or `with { type: 'text' }` imports. Instead, all scripts live as real, typechecked/linted source files and are bundled into static `*.gen.ts` modules at build time by `scripts/build-embedded.mjs`.

---

## Where Each Kind of Script Lives

### 1. Guest VM operations → `packages/guest` (`@agent-box/guest`)

Anything that runs inside a box or image-builder VM belongs in `@agent-box/guest`, which is bundled into one self-contained Node 24 CLI and installed into every VM template at `/usr/local/libexec/abx-guest` (`root:root`, mode `0755`).

- Add the typed payload to `GuestCommandPayloads` in `packages/guest/src/types.ts`.
- Implement the command in `packages/guest/src/commands/<name>.ts` with unit tests beside it (`<name>.test.ts`).
- Wire it into the dispatcher in `packages/guest/src/main.ts` (preserving the stderr redaction policy: never leak credentials or untrusted file contents to stderr).
- Invoke it from host code exclusively through the typed `guestCommand(command, payload, options)` builder in `packages/guest/src/command.ts`.
- **Reuse `packages/guest/src/files.ts`** (`guestHome`, `ownedDirectory`, `isOwnedFile`, `readOwnedBytes`, `readOwnedFile`, `replaceFile`, `removeFileDurable`) for all guest filesystem operations. Never re-implement symlink-safe traversal or atomic file replacement.
- `GUEST_CLI_DIGEST` and `GUEST_SESSION_DIGEST` are hashed into `ImageRecipe.artifactDigest` (`packages/images/src/recipe.ts`), so changes to `packages/guest` automatically invalidate older templates.

### 2. Host Node.js helper scripts → `*.script.ts`

When host code must spawn the host `node` helper (for example, `packages/agent-codex/src/codex-rpc.script.ts`), keep logic in a normal testable module (`codex-rpc-client.ts`) with a thin `.script.ts` entrypoint, and register the entrypoint in `scripts/build-embedded.mjs`.

### 3. POSIX shell scripts → `*.sh`

Use POSIX `sh` only where a shell genuinely beats Node:

- **Host Git wrappers** where `abx` must not require Node on the host (`packages/git/src/scripts/write-bundle.sh`, `land-transaction.sh`).
- **VM base bootstrap / cleanup** that runs before `abx-guest` is copied into the builder (`packages/images/src/scripts/prepare-base.sh`, `clean-base.sh`).
- **Interactive terminal wrapping** where keeping a Node process resident around `dtach` is undesirable (`packages/guest/scripts/abx-session.sh`, installed at `/usr/local/libexec/abx-session`).

Rules for `.sh` files:

- Start with `#!/bin/sh` and `set -eu` (except interactive wrappers that intentionally inspect `$?`).
- Pass structured inputs via explicit `ABX_*` environment variables instead of long positional argument lists (`$1`..`${11}`). Keep `"$@"` for a single forwarded command vector.
- Never nest `awk` or `node -e` scripts inside shell quotes.
- Verify syntax with `sh -n <file>` (and `shellcheck -s sh` when available).

### What may stay inline

Short, declarative SQLite queries (such as `packages/smolvm/src/machine-network.ts` and `packages/agent-opencode/src/host-login.ts`) and single-expression `awk` filters (`packages/auth/src/providers.ts`) may stay as small named constants.

---

## Build & Development Workflow

1. **Edit source files only** — never edit `**/generated/*.gen.ts` by hand.
2. **Rebuild embedded bundles** after changing any file in `packages/guest/src/`, `packages/guest/scripts/`, `packages/images/src/scripts/`, `packages/git/src/scripts/`, `packages/agent-codex/src/codex-rpc*.ts`, or `skills/abx/SKILL.md` (embedded as the `abx skill` text):
   ```sh
   node scripts/build-embedded.mjs
   # or: pnpm run build:scripts / make scripts
   ```
   `scripts/build-embedded.mjs` uses Rolldown (`vite-plus/pack`) to bundle TypeScript entrypoints to deterministic Node 24 CJS strings and emits the `*.gen.ts` files along with their SHA-256 digests.
3. **Update recipe digests if guest bundles changed**: `packages/images/src/recipe.test.ts`, `apps/cli/src/auth/verification/provider.test.ts`, `apps/cli/src/status/readiness.test.ts`, and `apps/cli/src/boxes/lifecycle.test.ts` pin expected `artifactDigest` values that include `GUEST_CLI_DIGEST` and `GUEST_SESSION_DIGEST`.
4. **Test**:
   - Unit-test guest command functions directly in `packages/guest/src/**/*.test.ts`.
   - Test host-built `guestCommand(...)` argv arrays end-to-end on macOS or Linux using `runGuestCommand` / `resolveGuestTestCommand` from `@agent-box/guest/testing` (which strips `timeout` and maps `/usr/local/libexec/abx-guest` to a cached `.cjs` copy of the generated bundle).
5. **Verify before finishing**:
   ```sh
   node scripts/build-embedded.mjs --check   # fails if any *.gen.ts is stale
   ./node_modules/.bin/tsc --noEmit
   ./node_modules/.bin/vp test run apps/cli/src packages
   make                                      # runs scripts target + scriptc native build
   ```
