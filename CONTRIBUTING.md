# Development guide

## Setup

### macOS

You need an Apple Silicon Mac with Node.js 24+ (CI tests Node 24 and 26), `pnpm` 12 (`packageManager` in `package.json`), and the Xcode Command Line Tools. [smolvm 1.37.7](https://github.com/smol-machines/smolvm/releases/tag/v1.37.7) is needed only to run the real-VM e2e tests and to try the CLI.

### Linux

Linux development targets `x86_64` and `arm64` on glibc (`musl` is out of scope). You need:

- Node.js 26 (`engines.node` is `>=24`; Linux CI uses Node 26) and `pnpm` 12 (`packageManager` in `package.json`).
- `clang` (`Makefile` sets `SCRIPTC_LINKER=clang` on Linux; `gcc` and `SCRIPTC_LINKER=cc` do not work with `scriptc`), `build-essential` (system linker and glibc headers), and GNU `make`.
- Runtime host tools for tests: `/usr/bin/sqlite3`, Git 2.39+ at `/usr/bin/git`, coreutils (`timeout`, `mkfifo`, `sleep`, `rm`, `sha256sum`), and `python3` (for native FFI test drivers).
- For real-VM e2e tests: `/dev/kvm` read/write access for your unprivileged account, local `ext4` for state, and a verified [smolvm 1.37.7](https://github.com/smol-machines/smolvm/releases/tag/v1.37.7) install.

```sh
pnpm install --frozen-lockfile
make
```

`pnpm install --frozen-lockfile` runs `scriptc`'s native install via `allowBuilds: { scriptc: true }` in `pnpm-workspace.yaml`. The lint preset `@yieldkit/oxlint-config` is public on npm.

`make` bundles embedded guest and helper scripts (`node scripts/build-embedded.mjs`), compiles the C files in `apps/cli/native` into `build/<os>-<arch>/`, links `build/<os>-<arch>/abx` with `scriptc`, and publishes `build/abx` as the entry point. `scriptc` is the real compiler for this code: type-checking passing does not mean `make` passes, so run both.

On Linux, the compiled binary's glibc requirement follows the build host's glibc (the native `_Fork` renewal probe requires at least `GLIBC_2.34`, while the linked binary inherits higher symbol versions from the build host). Release artifacts (one per architecture) are built on Ubuntu 24.04 runners (`ubuntu-24.04` and `ubuntu-24.04-arm`). The release workflow measures the highest required `GLIBC_*` symbol of each archive and records it as that release's minimum (`GLIBC_2.38` for v0.1.0). Check `readelf --version-info build/abx` or run `python3 apps/cli/e2e/native/installed-host.py` to inspect the highest required `GLIBC_*` symbol. [apps/cli](apps/cli/README.md) explains the build.

## Layout

| Path         | Holds                                                                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli`   | The `abx` executable: commands, platform checks, box lifecycle, native C.                                                                                        |
| `packages/*` | Libraries the CLI links: host platform policy/trust, guest CLI, smolvm wrapper, network policy, Git review and landing, image builder, auth, and agent adapters. |
| `scripts`    | Build-time embedded script bundler (`scripts/build-embedded.mjs`).                                                                                               |

All packages are private and have no per-package scripts. Run everything from the repository root. The dependency graph is in [architecture page](https://sandrinodm.github.io/agent-box/project/architecture/).

## Commands

| Command                       | Does                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm run build`              | Same as `make` (builds `build/<os>-<arch>/abx` and publishes `build/abx`).                                                           |
| `pnpm run build:scripts`      | Runs `node scripts/build-embedded.mjs` to rebuild generated embedded script modules.                                                 |
| `pnpm run check`              | `node scripts/build-embedded.mjs --check` and `tsc --noEmit` over `apps` and `packages`.                                             |
| `pnpm run test`               | Unit tests of the CLI and all packages via `vp test`.                                                                                |
| `pnpm run test:e2e:novm`      | Runs `make`, then the compiled-binary e2e tests that do not need a VM.                                                               |
| `pnpm run test:e2e:kvm-smoke` | Runs `make`, then checks a real Linux KVM box with an image that contains no third-party agents.                                     |
| `pnpm run test:e2e`           | Runs `make`, then all of `apps/cli/e2e` except the KVM smoke test (non-VM tests and the real-VM suite).                              |
| `make test-native`            | Compiles and runs the C FFI host test suite (`apps/cli/e2e/native/host-test.py`).                                                    |
| `make test-native-pty`        | Compiles and runs the native PTY/terminal probe suite (`apps/cli/e2e/native/terminal-test.py`).                                      |
| `pnpm run format`             | Formats `apps`, `packages`, `scripts` and the config files with `vp fmt` (including `scripts`). `pnpm run format:check` only checks. |
| `pnpm run lint`               | `vp lint` over `apps`, `packages` and `scripts`.                                                                                     |

Before sending a change, `pnpm run check`, `pnpm run lint`, `pnpm run test`, `pnpm run format:check` and `pnpm run test:e2e:novm` should pass.

## Test tiers

- **Unit tests** sit beside the source as `*.test.ts` and run with `pnpm run test`. They fake smolvm and build temporary Git repositories. They need no VM. To run one package, use `pnpm exec vp test run packages/git` from the root.
- **Native C/FFI tests** run via `make test-native`, `make test-native-pty`, and `python3 apps/cli/e2e/native/installed-host.py` (which verifies `abx_exec`, `abx_spawn_wait`, `abx_spawn_worker`, `abx_lock`, `abx_unlock`, mode-`0600` locks, `/proc/self/exe` worker respawn across binary replacement on Linux, and the highest required `GLIBC_*` version).
- **Compiled-binary tests without a VM** run via `pnpm run test:e2e:novm`. They cover help, auth status, presentation, the wizard, launch preflight, diagnostics, and the TUI.
- **Linux KVM smoke** runs via `pnpm run test:e2e:kvm-smoke`. It prepares the pinned base image, then uses the compiled CLI to exercise a real offline box. The base image and Debian package setup need network access. The smoke isolates the VM lifecycle from agent downloads and installation.
- **Full real-VM suite** runs via `pnpm run test:e2e`. `apps/cli/e2e/abx.test.ts` builds an image with the pinned agents, creates machines, and runs the Git round trip. It needs smolvm 1.37.7, virtualization (`/dev/kvm` and local `ext4` on Linux), and network access.

When you run the binary by hand, set `ABX_HOME` (and `ABX_SMOLVM_STATE_DIR` if testing smolvm state) to a scratch directory on local `ext4` so you do not touch `~/.abx` or default smolvm machines. The saved auth config, `config.toml`, is inside `ABX_HOME`.

### Linux VM harness and CI

Contributors on macOS can run Linux unit, native, and compiled tests inside a local Linux VM harness (for example a smolvm-hosted Debian or Ubuntu guest with nested KVM, `ext4` state, and an unprivileged user with UID ≠ 1000 so Linux `:uid=1000,gid=1000` transcript mapping is exercised). Sync a clean source archive excluding `build/`, `.abx/`, and `.git/`, build with `clang`, `pnpm` 12, and Node 26, and pass throwaway `ABX_HOME` and `ABX_SMOLVM_STATE_DIR` paths. Runs that exercise KVM require a Linux host or guest with access to `/dev/kvm`.

When diagnosing a boot failure on nested KVM, run the smoke and full suites one at a time. smolvm 1.37.7 ends a cold boot after 30 seconds without visible progress. [Pinned smolvm watchdog](https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L23-L86)

`.github/workflows/ci.yml` runs three job groups:

- `check`: `macos-26` on Node 24 and 26 (release builds use `macos-15`) (unit tests and `test:e2e:novm`). Node 26 also runs the native test drivers, installed-host probe, formatter, linter, and type checks.
- `linux`: Ubuntu 24.04 `x86_64` and `arm64` on Node 26 (unit tests, native test drivers, installed-host probe, verified smolvm 1.37.7 install, `test:e2e:novm`, format, lint, check).
- `linux-kvm`: Ubuntu 24.04 `x86_64` on Node 26 with `/dev/kvm`. The job runs the base-image smoke and the full agent suite as separate steps. Both must pass.

`CI required` passes only when all three job groups succeed. Once GitHub has recorded that check, require it in the `main` ruleset to cover Linux builds and tests in merge protection.

## Releasing

1. Merge the `apps/cli/package.json` version change and wait for CI to pass on that exact `main` commit. Push a matching `v<version>` tag from that commit using an account allowed by the `v*` tag ruleset. Keep tag creation restricted and tag updates and deletions blocked.
2. The `release` environment (required reviewer and wait timer) gates both the `sign-macos` and `publish` jobs. Store `APPLE_DEVELOPER_ID_CERTIFICATE` (base64-encoded Developer ID Application `.p12`), `APPLE_DEVELOPER_ID_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_TEAM_ID`, and `APPLE_APP_SPECIFIC_PASSWORD` as environment secrets. When all six are set, every release must reach a notarization status of `Accepted`. Developer ID signing is currently parked: with none of the six set, releases ship the macOS binary with only its ad-hoc linker signature, and the release notes say so. Setting only some of them fails the release.
3. Approve publication after the archive smoke tests pass. The publish job checks that the tag still points at the verified commit, then publishes macOS arm64, Linux x86_64, and Linux arm64 archives with the measured Linux `GLIBC_*` minimums. It attests the archives and `SHA256SUMS`. The archive filenames use `_` in place of `+` when the version includes SemVer build metadata.

Keep [immutable releases](https://docs.github.com/en/repositories/releasing-projects-on-github/immutable-releases) enabled to lock release assets after publication. The workflow uploads all four assets to the draft it created and verifies their GitHub-reported checksums before publishing that draft. If a run is interrupted, check the tag's release state before rerunning. Use the draft ID in the job log to identify an abandoned draft and keep its tag when removing it. Use a new version for any correction to a published release.

## Adding a command

1. Create `apps/cli/src/commands/<name>.ts` that exports a `Command`: name, summary, usage, arguments, flags (built with `flag()` from `flags.ts`), notes, examples and `run`. Throw `UsageError` for bad input so the exit status is 2. Use `rm.ts` as a small example.
2. Add it to `COMMANDS` in `commands/registry.ts`. Help, `abx help --json` and dispatch all come from that list.
3. Put the logic in `apps/cli/src/boxes` or a package, not in the command file. `commands` may import `boxes`, but `boxes` must not import `commands`.
4. Add tests beside the command and update `apps/cli/e2e/help.test.ts` if the help output changes.
5. Update the [CLI reference](https://sandrinodm.github.io/agent-box/reference/cli/) on the docs site and check it against `abx help --json`.

## Adding an agent

Follow the steps in [packages/agent-api](packages/agent-api/README.md#adding-an-agent). Document the agent in the [Authentication section](https://sandrinodm.github.io/agent-box/authentication/access-modes/) of the docs site and add a README beside the adapter.

## Documentation site

User documentation is at https://sandrinodm.github.io/agent-box/ and its source lives on the orphan `docs-site` branch, which is never merged into `main`. To work on it:

```sh
git worktree add ../agent-box-docs docs-site
cd ../agent-box-docs
npm ci
npm run dev   # http://localhost:4321/agent-box/
```

Before pushing, run check, then build, then check again: `npx @cloudflare/nimbus-docs check`, `npm run build`, `npx @cloudflare/nimbus-docs check`. Pushes to `docs-site` deploy through its `.github/workflows/pages.yml`. A change to user-facing behavior on `main` needs a matching docs-site update, in a separate commit on that branch.

Every `abx` command in the docs must exist in the current binary with that syntax. Check it with `abx help <command>`. Packages must not name `abx` commands in their errors; `apps/cli/src/output/errors.ts` adds those.
