# Changelog

All notable changes to `agent-box` (`abx`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `abx skill` prints a `SKILL.md` that teaches a coding agent on the host, such as Claude Code or Codex, to drive `abx`: check readiness, launch boxes headlessly, review with `abx diff`, land, and clean up. `abx skill install` writes it to `~/.claude/skills/abx/SKILL.md` (or `$CLAUDE_CONFIG_DIR`); pass `--agent codex` for `~/.codex/skills` (or `$CODEX_HOME`), or `--dir DIR` for any other agent. Run it again with the same options after upgrading `abx`. With several agents, a failure for one is listed under `failed` and the others are still installed. The source is `skills/abx/SKILL.md` in the repository.

## [0.3.0] - 2026-12-02

### Added

- Claude `anthropic/oauth-token`: a host-managed Claude subscription token from `claude setup-token`, delivered as `CLAUDE_CODE_OAUTH_TOKEN`. The token stays on the host and is substituted only on requests to `api.anthropic.com`, like an API key. Run `abx auth set claude` and `abx auth verify claude`.
- `abx auth connectors <agent> on|off`, plus `--connectors` and `--no-connectors` on the launch that creates a box, to load the claude.ai connectors of the signed-in account. They are off by default and only `anthropic/login` can use them, because setup-token tokens and API keys lack the scope. With them on, the box also allows `mcp-proxy.anthropic.com`. `abx auth status --json` reports `connectors` per agent and `abx ls --json` per box.
- `--workspace <WORKSPACE>` on `abx rm` and `abx stop` to target a registered workspace by id, short id, name, or path without relinking a host folder. Useful for stopping or removing boxes in `id-differs` and `missing-folder` workspaces. Cannot be combined with `--no-git` (or `--all` on `stop`).

### Changed

- `abx auth set claude` without `--mode` now saves `anthropic/oauth-token` instead of `anthropic/api-key`. Pass `--mode api-key` for an API key. Saved settings and existing boxes are unchanged. `abx auth set cursor` now requires `--mode`, as it effectively did before.

## [0.2.1] - 2026-12-02

### Removed

- Version-one image metadata, written by `abx` before 0.1.0. No current agent pin could use those images any more; `abx` now reports them as needing a rebuild, and `metadataVersion` in `abx image --json` and `abx status --json` is always `2` (or `null` without an image). Run `abx image build --rebuild`.

### Security

- Pin `ws` 8.23.0 (GHSA-37g9-w4hg-h9qr) and `cross-spawn` 7.1.0 (GHSA-ghv9-86vm-4v8m) in Pi's install lockfile. This changes the image recipe, so run `abx image build`.

## [0.2.0] - 2026-12-02

### Changed

- Require `smolvm 1.38.2` instead of `1.37.7`. Install it and rerun `abx auth verify`, because the smolvm version is part of each verification result.
- Bump the pinned agents: Claude Code 2.1.334, Codex 0.173.0, Cursor CLI `2026.12.02-5c6ebdc`, and Antigravity 1.5.21. Host-managed Codex login now needs the host `codex` CLI at exactly 0.173.0. The new pins change the image recipe, so run `abx image build` to build an image with them.

## [0.1.0] - 2026-11-30

### Added

- Native `abx` CLI for Apple Silicon and Linux (`x86_64` and `arm64`), compiled via `scriptc` and C FFI (`apps/cli/native`).
- MicroVM isolation backed by pinned `smolvm 1.37.7` with per-box disk and egress allowlists.
- Built-in adapters for Claude Code, Codex, OpenCode, Pi, Antigravity (`agy`), and Cursor.
- Git workflow (`abx diff`, `abx land`, `abx rm`) with review-bound landing, fast-forward/merge/squash modes, and execution-sensitive path confirmation.
- Scratch boxes (`--no-git`) and workspace registry/linking (`abx workspace`).
- Authentication routes (`masked`, `global`, `local`), host secret provider references (`keyring://`, `op://`, `pass://`, `gopass://`, `sops://`, `systemd-creds://`), and live verification (`abx auth verify`).
- Interactive terminal wizard (`abx wizard`), readiness overview (`abx status`), and versioned JSON output / error envelopes (`--json`, `abx help --json`).
- Install script (`scripts/install.sh`) that downloads a release, verifies it against `SHA256SUMS` (and optionally its build provenance), and installs `abx` to `~/.local/bin`.

### Known limitations

- The macOS binary is not signed with an Apple Developer ID or notarized. The install script is not affected. A copy downloaded through a browser needs `xattr -d com.apple.quarantine abx` before the first run.

### Security

- Linux rejects group- or other-writable components in trusted executable paths, installation trees, and state, including paths that use a private primary group. Remove the write bits from the reported component with `chmod go-w <path>`.
