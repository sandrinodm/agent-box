# Changelog

All notable changes to `agent-box` (`abx`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Native `abx` CLI for Apple Silicon and Linux (`x86_64` and `arm64`), compiled via `scriptc` and C FFI (`apps/cli/native`).
- MicroVM isolation backed by pinned `smolvm 1.37.0` with per-box disk and egress allowlists.
- Built-in adapters for Claude Code, Codex, OpenCode, Pi, Antigravity (`agy`), and Cursor.
- Git workflow (`abx diff`, `abx land`, `abx rm`) with review-bound landing, fast-forward/merge/squash modes, and execution-sensitive path confirmation.
- Scratch boxes (`--no-git`) and workspace registry/linking (`abx workspace`).
- Authentication routes (`masked`, `global`, `local`), host secret provider references (`keyring://`, `op://`, `pass://`, `gopass://`, `sops://`, `systemd-creds://`), and live verification (`abx auth verify`).
- Interactive terminal wizard (`abx wizard`), readiness overview (`abx status`), and versioned JSON output / error envelopes (`--json`, `abx help --json`).

### Security

- Linux rejects group- or other-writable components in trusted executable paths, installation trees, and state, including paths that use a private primary group. Remove the write bits from the reported component with `chmod go-w <path>`.
