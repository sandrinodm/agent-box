# agent-box

[![CI](https://github.com/sandrinodm/agent-box/actions/workflows/ci.yml/badge.svg)](https://github.com/sandrinodm/agent-box/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`abx` runs a coding agent or a shell in its own smolvm microVM on Apple Silicon macOS or on x86_64 and arm64 Linux. Each box has its own disk and network policy. In a Git checkout the agent works on a guest branch seeded from your current commit, and its commits come back to your checkout only after you review them with `abx diff` and `abx land`.

Built-in agents: Claude Code, Codex, OpenCode, Pi, Antigravity (`agy`) and Cursor.

## Status

Pre-release. The CLI version is 0.0.0, nothing is published, and recent changes to the command syntax kept no compatibility aliases. Use `abx help auth <agent>` to see available login modes and `abx auth status` to check saved settings and verification for the active image.

| Host platform         | Guest arch |
| --------------------- | ---------- |
| macOS `arm64`         | `arm64`    |
| Linux `x86_64` (glibc) | `amd64`    |
| Linux `arm64` (glibc)  | `arm64`    |

On Linux, run operational commands as an unprivileged user. As root, only `help`, `--version`/`-V`, `--agent-mode`, and `status` are available. Operational commands return `host-unsupported` (exit 125) when run as root.

## Requirements

- **macOS:** Apple Silicon. Node.js 24+, `pnpm` 12, and the Xcode Command Line Tools to build from source (end users running a prebuilt `abx` binary do not need Node.js or `pnpm`).
- **Linux:** x86_64 or arm64 with glibc (`musl` is out of scope).
  - An unprivileged user account with read and write access to `/dev/kvm` (typically `sudo usermod -aG kvm "$USER"`, then log in again).
  - Local `ext4` filesystem for `ABX_HOME` and smolvm state.
  - System tools at fixed paths: `/usr/bin/sqlite3`, Git 2.39+ at `/usr/bin/git`, and coreutils (`timeout`, `mkfifo`, `sleep`, `rm`, `sha256sum`; Ubuntu 26.04's Rust coreutils at `/usr/lib/cargo/bin/coreutils` are trusted). Optional: `mkfs.ext4`, `infocmp`, and secret providers (`pass`, `gopass`, `sops`, `op`, `secret-tool`, or `systemd-creds` where `--user` is supported).
  - On Ubuntu 26.04, AppArmor and unprivileged-userns restrictions are active by default and smolvm 1.37.0 boots without denials.
  - To build from source: Node.js 26 (`engines.node >= 24`), `pnpm` 12, `clang` (linker driver; `gcc` does not work), `build-essential` (system linker and glibc headers), and GNU `make`. Built binaries inherit the build host's glibc floor; GitHub Releases build one artifact per architecture on Ubuntu 24.04 runners (glibc 2.39), so release binaries need glibc ≥ 2.39 and document their measured `GLIBC_*` minimum.
- **[smolvm 1.37.0](https://github.com/smol-machines/smolvm/releases/tag/v1.37.0):** Other versions are rejected. `abx` never searches `PATH`. On macOS it checks `~/.local/bin/smolvm`, `/opt/homebrew/bin/smolvm`, and `/usr/local/bin/smolvm`. On Linux it checks `~/.local/bin/smolvm`, `/usr/local/bin/smolvm`, and `/opt/smolvm/smolvm`, and validates the launcher and install tree before running even `--version`. Set `ABX_SMOLVM` to an absolute path for another supported install location.

## Install

No release is published yet (see [Status](#status)). Once a release is published, replace `VERSION` below with the published release version, or [build from source](#build-from-source) now.

### macOS (`darwin-arm64`)

Once a release is published, download the `darwin-arm64` archive from [GitHub Releases](https://github.com/sandrinodm/agent-box/releases), verify its checksum against `SHA256SUMS` (and optionally its build provenance attestation with `gh attestation verify`), and place `abx` on your `PATH`:

```sh
VERSION="0.1.0" # example; replace once a release is published
ARCHIVE="abx-$(printf '%s' "$VERSION" | tr '+' '_')-darwin-arm64.tar.gz"
curl -fLO "https://github.com/sandrinodm/agent-box/releases/download/v${VERSION}/${ARCHIVE}"
curl -fLO "https://github.com/sandrinodm/agent-box/releases/download/v${VERSION}/SHA256SUMS"
shasum -a 256 -c --ignore-missing SHA256SUMS
# Optional: verify GitHub build provenance attestation (requires gh CLI)
gh attestation verify "$ARCHIVE" --repo sandrinodm/agent-box \
  --signer-workflow sandrinodm/agent-box/.github/workflows/release.yml \
  --source-ref "refs/tags/v${VERSION}" --deny-self-hosted-runners
tar -xzf "$ARCHIVE"
install -m 0755 abx /usr/local/bin/abx
abx --version
abx status
```

### Linux (`linux-x86_64-gnu`, `linux-arm64-gnu`)

Linux release archives are built on `ubuntu-24.04` (`x86_64`) and `ubuntu-24.04-arm` (`arm64`) runners with glibc 2.39. Each GitHub Release lists the measured `GLIBC_*` minimum for its artifacts.

Once a release is published, download the archive for your architecture and `SHA256SUMS`, verify the checksum (and optionally the build provenance attestation with `gh attestation verify`), install `abx` with safe permissions (`~/.local/bin` for your user or `/usr/local/bin` system-wide), and run `abx status`:

```sh
VERSION="0.1.0" # example; replace once a release is published
case "$(uname -m)" in
  x86_64)  TARGET="linux-x86_64-gnu" ;;
  aarch64) TARGET="linux-arm64-gnu" ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
ARCHIVE="abx-$(printf '%s' "$VERSION" | tr '+' '_')-${TARGET}.tar.gz"

curl -fLO "https://github.com/sandrinodm/agent-box/releases/download/v${VERSION}/${ARCHIVE}"
curl -fLO "https://github.com/sandrinodm/agent-box/releases/download/v${VERSION}/SHA256SUMS"
sha256sum --check --ignore-missing --strict SHA256SUMS
# Optional: verify GitHub build provenance attestation (requires gh CLI)
gh attestation verify "$ARCHIVE" --repo sandrinodm/agent-box \
  --signer-workflow sandrinodm/agent-box/.github/workflows/release.yml \
  --source-ref "refs/tags/v${VERSION}" --deny-self-hosted-runners
tar -xzf "$ARCHIVE"

# Per-user install (ensure ~/.local/bin is on PATH; mkdir -p preserves existing directory modes):
mkdir -p ~/.local/bin
install -m 0755 abx ~/.local/bin/abx

# Or system-wide install (avoid group-writable /usr/local such as Debian root:staff):
# sudo mkdir -p /usr/local/bin
# sudo install -m 0755 abx /usr/local/bin/abx

abx --version
abx status
```

## Build from source

From the repository root:

```sh
pnpm install --frozen-lockfile
make
export PATH="$PWD/build:$PATH"
abx --version
```

`pnpm install --frozen-lockfile` runs `scriptc`'s native install via `allowBuilds` in `pnpm-workspace.yaml`. `make` compiles into `build/<os>-<arch>/` and publishes `build/abx`; `make install` installs it to `/usr/local/bin/abx` (override with `PREFIX=...`). On Linux, `Makefile` uses `clang` as `scriptc`'s linker driver (`gcc` does not work). See [apps/cli](apps/cli/README.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for build details.

## First box

`abx help` has a "Start here" list, and this section follows it. `abx status` checks smolvm, the image, each agent's sign-in and the current folder, and prints what to run next. It can check a fresh installation before the first box exists.

```sh
abx status
```

Build the base image once. It downloads the agents you name into a disposable machine, checks two offline clones of it, and stores the result under `~/.abx/images`. Without names it includes all six agents.

```sh
abx image build claude codex
```

Save how the agent signs in, and verify it. This example uses a 1Password reference; `abx auth set claude` without `--from` prompts for the key instead. `abx auth verify` makes a real model request and can incur charges.

```sh
abx auth set claude --from 'op://Development/Anthropic/api-key'
abx auth verify claude
```

Then start a box from a Git checkout with at least one commit:

```sh
cd ~/src/app
abx claude fix-auth
```

The first launch creates the box `fix-auth`. The agent starts in `/work` as the guest user `agent`, on the branch `agent/fix-auth`. Press Ctrl-\\ to detach, and run the same command to reattach. `abx ls` lists the boxes, `abx stop fix-auth` stops one and keeps its disk, and `abx rm fix-auth` deletes it and archives its agent transcripts.

A box allows only the hosts its agents and login need. A box with no such hosts starts offline, for example a plain `abx shell` box, or a Cursor or Antigravity box before a login is chosen. Network settings are fixed at creation, and `abx net fix-auth` shows them. See [docs/network.md](docs/network.md).

Outside a Git checkout, or with `--no-git`, a box is a scratch box with an empty `/work` and no host files:

```sh
abx shell --no-git -- sh -c 'echo hello > /work/note'
abx shell --no-git -- cat /work/note
```

`abx wizard` builds these commands from menus, shows the exact command and prints or runs it. `abx help` lists every command, and `abx help --json` prints the same reference as JSON.

Scripts and coding agents should name the box and pass `--no-create`, so a typo cannot create one. The headless form is `abx claude fix-auth --no-create --no-tty -- -p "<task>"`, which exits 125 when `abx` itself fails. With `--json` (or `ABX_JSON=1`) a failure ends stderr with a JSON error envelope that carries a stable code. See [docs/agents.md](docs/agents.md).

### Linux quick start

Run as an unprivileged user (never root) on x86_64 or arm64 Linux with `ABX_HOME` and smolvm state on local `ext4`:

1. Ensure `/dev/kvm` is readable and writable (usually `sudo usermod -aG kvm "$USER"`, then log in again) and install `/usr/bin/sqlite3` and Git 2.39+ (`abx status` prints distro-specific package commands).
2. Install [smolvm 1.37.0](https://github.com/smol-machines/smolvm/releases/tag/v1.37.0), verify its SHA-256 (`x86_64`: `899dce2a1145f0a0519a41e7a13a7c5cad49dc530d29a4f4aac19d57cd567775`; `arm64`: `8c5658f493c52c892251af43fff687d536e2dea7d1862aaffc9f513a91a825b1`), extract to `~/.smolvm`, and link `~/.local/bin/smolvm`:

```sh
ARCH="$(uname -m)" # x86_64 or aarch64
case "$ARCH" in
  x86_64)  ASSET="smolvm-1.37.0-linux-x86_64.tar.gz"; SHA="899dce2a1145f0a0519a41e7a13a7c5cad49dc530d29a4f4aac19d57cd567775" ;;
  aarch64) ASSET="smolvm-1.37.0-linux-arm64.tar.gz";  SHA="8c5658f493c52c892251af43fff687d536e2dea7d1862aaffc9f513a91a825b1" ;;
esac
curl -fLO "https://github.com/smol-machines/smolvm/releases/download/v1.37.0/${ASSET}"
printf '%s  %s\n' "$SHA" "$ASSET" | sha256sum -c -
mkdir -m 0700 -p ~/.smolvm ~/.local/bin
tar -xzf "$ASSET" -C ~/.smolvm --strip-components=1 --no-same-permissions
ln -sf ~/.smolvm/smolvm ~/.local/bin/smolvm
```

3. Check readiness, then build a native image and configure a headless secret reference (`pass://`, `sops://`, or `op://`):

```sh
abx status
abx image build claude codex
abx auth set claude --from 'pass://work/anthropic-api-key'
abx auth verify claude
abx claude fix-auth
```

## Review and land

```sh
abx diff fix-auth
abx land fix-auth
```

`diff` prints the guest's commits as a patch. `land` applies exactly what the last `diff` showed, as a fast-forward by default. Use `--merge` or `--squash` on both commands for other modes. If a change touches a path that can run code on your machine, such as a CI workflow or a Git hook manager config, `land` lists the paths and refuses until you repeat it with `--allow-executable`. `abx rm` refuses to delete a Git box that holds commits you never landed unless you pass `--force`. Details are in [docs/git-workflow.md](docs/git-workflow.md).

## Authentication

Each box records its agent, provider, login method and access route (`masked`, `global` or `local`) when it is created. `masked` keeps the secret on the host and gives the guest a handle for one endpoint. `global` and `local` let the agent sign in inside the box. `abx auth status` shows what each agent offers. `abx auth set`, `login`, `verify`, `refresh` and `revoke` change it. The routes, Linux providers, trusted host-login installs, per-agent commands and storage layout are in [docs/authentication.md](docs/authentication.md).

## Where things live

Everything `abx` writes on the host is under `~/.abx`, or under `ABX_HOME` when you set it. On Linux, both `ABX_HOME` and the smolvm state directory must reside on local `ext4`. The only file you edit there is `config.toml`, which holds saved auth selections and secret references, never secret values. `abx` writes everything else as JSON.

Once the home exists with a valid layout, host diagnostics go into `logs/YYYY-MM-DD.jsonl`. Each command has a run ID you can use to trace its steps, timings and failures. See [Diagnostic logs](docs/troubleshooting.md#diagnostic-logs).

Each Git checkout or scratch folder is a workspace with its own directory, `~/.abx/workspaces/<name>-<id8>/`. A workspace directory holds one directory per box, with its record, its Git staging repository and its transcripts. `abx workspace` shows the one for the current folder, and `abx workspace ls` lists them all. The id that ties a folder to its workspace is kept in `.git/abx/workspace.json` for a Git checkout and `.abx/workspace.json` for a scratch folder, so moving the folder keeps its boxes. `abx workspace link` and `abx workspace new` repair a lost marker or a copied folder. A scratch box in a Git checkout (`--no-git`) leaves an untracked `.abx/` in the working tree.

Each box shares exactly one host directory with its guest, `~/.abx/workspaces/<name>-<id8>/boxes/<box>-<id8>/transcripts`, mounted at `/abx/transcripts` (using `:uid=1000,gid=1000` on Linux so host files stay owned by your account). Claude Code and Codex write their conversation transcripts into it, so they survive `abx rm`, which moves the whole box directory to `archive/` in the same workspace. Treat the directory as untrusted guest output. The guest can change, delete or fill it, and it can contain symlinks to host paths, so read it without following symlinks. Credentials, logins and `config.toml` are outside every mounted directory.

`abx` refuses `$HOME` as a scratch workspace and any folder inside `ABX_HOME`. A home from an older release (`~/.agent-box`, `~/.config/agent-box`) is ignored, not migrated; `abx` prints a one-line note the first time it creates `~/.abx` and finds them. The full tree and every lock file are in [docs/reference.md](docs/reference.md#files-on-the-host).

## Documentation

| Document                                           | Contents                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [docs/README.md](docs/README.md)                   | Index of everything below                                                                                        |
| [docs/reference.md](docs/reference.md)             | Commands, options, JSON output and error codes, exit codes, environment variables, files on the host, workspaces |
| [docs/agents.md](docs/agents.md)                   | Driving `abx` from a script or a coding agent                                                                    |
| [docs/authentication.md](docs/authentication.md)   | Access routes and per-agent login commands                                                                       |
| [docs/network.md](docs/network.md)                 | Network policy                                                                                                   |
| [docs/git-workflow.md](docs/git-workflow.md)       | Branches, `diff`, `land`, `rm`                                                                                   |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common errors, and the fix for each error code                                                                   |
| [docs/architecture.md](docs/architecture.md)       | Packages, CLI layout, box lifecycle                                                                              |
| [CONTRIBUTING.md](CONTRIBUTING.md)                 | Development setup, tests, adding commands and agents                                                             |
| [SECURITY.md](SECURITY.md)                         | Security model and private vulnerability reporting                                                               |
| [CHANGELOG.md](CHANGELOG.md)                       | Release history                                                                                                  |

## License

MIT. See [LICENSE](LICENSE).
