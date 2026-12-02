# @agent-box/cli

The `abx` executable. It parses commands, owns host state under `$ABX_HOME` (`~/.abx`), and calls the packages that talk to smolvm, Git, and credential stores. The user guide is the [root README](../../README.md).

## Build

From the repository root:

```sh
pnpm install --frozen-lockfile
make
```

`scriptc` compiles `src/native-main.ts` to a native binary for Apple Silicon macOS (`darwin-arm64`) or glibc Linux (`linux-x86_64`, `linux-arm64`). `musl` is out of scope. On Linux, `Makefile` sets `SCRIPTC_LINKER=clang`. `gcc` does not work. Release binaries are built on Ubuntu 24.04 and need the glibc version the release workflow measures for each archive (`GLIBC_2.38` for 0.1.0); the release notes record it.

`make` writes `build/<os>-<arch>/abx` and publishes `build/abx`. `scriptc`, not `tsc`, decides whether the code builds.

`native/` is the C layer `native-main.ts` calls: process replacement for `smolvm machine exec`, spawn-and-wait, `close_range` on Linux, `flock`, NSS account lookup, the detached renewal worker, step progress, and raw mode for the wizard and TUI.

## Layout

| Path              | Holds                                                                       |
| ----------------- | --------------------------------------------------------------------------- |
| `src/commands/`   | One file per command. `registry.ts` feeds `abx help` and `abx help --json`. |
| `src/boxes/`      | Box lifecycle: create, launch, stop, land, remove.                          |
| `src/auth/`       | `config.toml`, host logins, credential verification.                        |
| `src/sessions/`   | Terminal handoff and one-shot launches.                                     |
| `src/platform/`   | Host requirement probes, `/dev/kvm`, install hints.                         |
| `src/status/`     | The readiness check behind `abx status`.                                    |
| `src/output/`     | Terminal styling and the JSON error envelope.                               |
| `src/home.ts`     | `$ABX_HOME` layout. Imports nothing from `boxes/` or `auth/`.               |
| `src/workspaces/` | Workspace markers and `abx workspace`.                                      |
| `e2e/`            | Tests that run the compiled binary.                                         |

Imports go one way: `commands` import `boxes`, and `boxes` import `auth`. `boxes`, `auth`, and `workspaces` import `home.ts`.

## Tests

| Tier                     | Run from the repository root       | Needs                                                                  |
| ------------------------ | ---------------------------------- | ---------------------------------------------------------------------- |
| Unit                     | `pnpm run test`                    | No VM.                                                                 |
| Native C / FFI           | `make test-native test-native-pty` | A C toolchain and `python3`.                                           |
| Compiled binary, no VM   | `pnpm run test:e2e:novm`           | `build/abx`.                                                           |
| Compiled binary, real VM | `pnpm run test:e2e`                | smolvm 1.38.2, virtualization, and network access for the image build. |
