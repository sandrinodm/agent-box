# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report security issues privately using [GitHub Private Vulnerability Reporting](https://github.com/sandrinodm/agent-box/security/advisories/new). Include:

- A clear description of the issue and affected component (CLI, credential handling, Git landing, network policy, image build, or native C layer).
- Minimal reproduction steps or a proof of concept.
- Your assessment of the impact.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security Model & Scope

`agent-box` (`abx`) runs coding agents inside isolated `smolvm` microVMs on Apple Silicon Macs and Linux (`x86_64` and `arm64`) with explicit network allowlists, host-side secret substitution (`masked` access backed by macOS Keychain or Linux secret providers such as `pass`, `gopass`, `sops`, `op`, `systemd-creds`, and optional `secret-tool`, as well as trusted host-managed logins), and reviewed Git bundle landing.

Areas in scope for security reports:

- Host filesystem escapes, symlink traversal, or permission bypasses in `~/.abx`, workspace markers, or `/abx/transcripts`.
- Bypassing Git landing checks (execution-sensitive paths, hooks, symlinks, submodules, LFS).
- Credential leakage from host secret providers, masked bindings, or renewal workers into logs, error output, or unauthorized boxes.
- Bypassing network allowlists or VM policy verification.
- Command injection or privilege issues in host helper invocations or native C FFI code (`apps/cli/native/`).

Out of scope:

- Vulnerabilities inside third-party agent CLIs or upstream `smolvm` itself (please report those upstream, though we welcome a heads-up if a pin update is needed).
- Compromising credentials explicitly granted to a guest via `--access local` or `--access global` (see [Access modes](https://sandrinodm.github.io/agent-box/authentication/access-modes/)).

## Supported Versions

Security fixes are applied to the latest release and the pinned `smolvm` version documented in [README.md](README.md).
