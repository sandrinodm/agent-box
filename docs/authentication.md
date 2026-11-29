# Authentication

Each box records its agent, upstream provider, login method and credential access when it is created. Changing a saved default applies to future boxes only. `abx auth status` shows what is available and what is saved. `abx ls --all` shows the access of existing boxes.

## Access routes

| Access   | Sign-in and refresh                                                                | What the guest can do                                                             | Reuse                                                                                  |
| -------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `masked` | The host owns the secret reference or native login and renews subscription access. | Send authenticated requests through a per-box handle bound to one HTTPS endpoint. | Several boxes can use one host profile. Revoking a binding disables that box's handle. |
| `global` | The vendor CLI signs in and renews inside a trusted VM.                            | Read, use and update the real login.                                              | Name a profile when creating each box. One box holds it until a clean stop.            |
| `local`  | The vendor CLI signs in and renews inside the selected VM.                         | Read, use and update the real login.                                              | The login survives restarts on that box's disk. A new box signs in on its own.         |

Removing a guest-readable profile from a box cannot revoke a copy that guest software already made; use the provider's account controls for that.

## What each agent offers

`abx help auth <agent>` lists the same modes, plus routes marked `unsupported`: they exist upstream but a box cannot use them (for example Claude `anthropic/oauth-token`, Codex `openai/login`, and Cursor `cursor/api-key`, which the CLI turns into reusable guest tokens).

| Agent               | Masked                                                         | Global            | Local             |
| ------------------- | -------------------------------------------------------------- | ----------------- | ----------------- |
| Claude Code         | `anthropic/api-key`                                            | `anthropic/login` | `anthropic/login` |
| Codex               | `openai/api-key`, `openai/device` (host-managed ChatGPT login) | `openai/device`   | `openai/device`   |
| Antigravity (`agy`) | `google/api-key` (Gemini)                                      | `google/account`  | `google/account`  |
| Cursor              | none                                                           | none              | `cursor/login`    |
| Pi                  | `anthropic/api-key`, `openai/api-key`, `openai/chatgpt`        | none              | none              |
| OpenCode            | `anthropic/api-key`, `openai/api-key`, `openai/chatgpt`        | none              | none              |

`abx auth status` reports global access as `experimental`. A mode shows `verified` after a passing `abx auth verify` for the active image, and `unverified` otherwise. Enterprise Google access (ADC) and Claude subscription forwarding in masked mode are not supported. ChatGPT grants obtained through Codex, Pi and OpenCode belong to those applications and are not shared between them.

## Secrets from the host

`abx auth set <agent> --from URI` saves a reference, not the secret. Accepted schemes are `keyring://ACCOUNT`, `op://VAULT/ITEM/FIELD`, `pass://ENTRY`, `gopass://ENTRY`, `sops://ABSOLUTE-FILE#KEY` and `systemd-creds://NAME` (or `systemd-creds:///ABSOLUTE-FILE`, Linux only). The value is read just before a VM starts. Provider executables are resolved from fixed trusted system directories (`/usr/bin`, `/bin`, `/usr/local/bin` on Linux; plus `/opt/homebrew/bin` on macOS), never from `PATH`.

- **Linux headless hosts:** Use `pass://`, `gopass://`, `sops://`, or `op://` as primary providers. `systemd-creds://` is available only where the installed systemd supports `systemd-creds --user` (not Debian 12 / systemd 252).
- **Linux Secret Service (`secret-tool`):** Optional. `keyring://` and `abx auth set` without `--from` check for an already-running, unlocked `org.freedesktop.secrets` service on `DBUS_SESSION_BUS_ADDRESS` via `gdbus`. Without an unlocked session bus (for example over headless SSH), `abx auth set` without `--from` fails fast and suggests `--from pass://store/entry` or `--from sops:///path/to/secrets.enc.json#key`.
- **macOS Keychain:** With no `--from`, `abx` prompts on the terminal and stores the key via `security`.

The references are saved in `$ABX_HOME/config.toml` (`~/.abx/config.toml` by default). It is the only file in the home meant for editing, and an older `~/.config/agent-box/config.toml` is not read.

```sh
abx auth set claude --provider anthropic --mode api-key --from 'op://Development/Anthropic/api-key'
abx auth verify claude
abx claude service-task
```

A box can use a masked credential only after `abx auth verify <agent>` has passed for the active template on this host. Until then `abx` stops with `<agent> authentication is unavailable.` and the hint `Check abx auth status <agent>.` A new template, from `abx image build --rebuild`, needs a new verification. Guest logins (`global`, `local`) need no verification.

`abx auth verify` runs a real model turn on the selected account and can incur charges. For Claude it is one Sonnet 5.5 request with tools disabled and a CLI budget estimate of $0.05. A key mode uses one disposable VM, and a renewable mode uses two to test streaming, rotation and independent revocation. A passing result is stored with the active template and is bound to the local machine, host OS, CPU architecture, smolvm implementation and version, network backend (`virtio-net`), template, image digest, and adapter policy. Copying `$ABX_HOME` to another host leaves agents unverified until `abx auth verify <agent>` passes there, even when the OS and architecture match. Linux OS clones must have distinct `/etc/machine-id` values.

A failed repeat invalidates the earlier result for that host. Receipts from older releases that used only a platform identity or an image digest require a one-time `abx auth verify <agent>` on the current host.

## Host-managed ChatGPT logins (Codex, Pi, OpenCode)

Host-managed logins work on macOS and Linux. Install the matching native CLI on the host at the exact version the adapter pins: Codex 0.172.0, Pi 1.7.0, OpenCode 2.4.3 (OpenCode host login also requires `/usr/bin/sqlite3`). Sign in once under a profile name. The login is stored under `$ABX_HOME/profiles/host/<agent>/<profile>/`, and each CLI owns its own login.

On Linux, `abx` validates the client launcher, package tree, ELF binaries and required system helpers (`/usr/bin/env`, `/usr/bin/node`, `/usr/bin/sqlite3`) before running even `--version`. Trust roots, ownership and permission rules are in [Linux host issues](troubleshooting.md#linux-host-issues). In addition:

- **Lookup order:** `/usr/bin`, `/bin`, `/usr/local/bin`, then `~/.local/bin` (never `PATH`).
- **npm layout:** npm-installed Codex and Pi must use the exact `#!/usr/bin/env node` shebang, have a regular `package.json` file at the package root (`.../node_modules/@openai/codex/package.json` or `.../node_modules/@earendil-works/pi-coding-agent/package.json`; symlinks are refused), and have no ancestor `node_modules` directories above the prefix (such as `~/node_modules` or `~/.local/node_modules`).
- **No version managers:** installs under `nvm`, `asdf`, `nodenv`, `volta`, `fnm`, `mise`, or `n/versions` are rejected.

### Linux client installation

Install each client into `~/.local` or a protected system path such as `/usr/local`. Use modes such as `0755` or `0700` for directories.

| Client   | Pin       | Accepted Linux layout                                                                                                                                                                                                                         | Required system helper                                                                                                                               | `--version` output  |
| -------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Codex    | `0.172.0` | npm package `@openai/codex@0.172.0` (`.../node_modules/@openai/codex/bin/codex.js`, `#!/usr/bin/env node`, regular `package.json` at package root), or static/glibc Linux ELF64 `codex`                                                       | Native ELF `/usr/bin/node` (required for npm launcher; `/usr/bin/node`, `/bin/node`, or `/usr/local/bin/node` for standalone ELF) and `/usr/bin/env` | `codex-cli 0.172.0` |
| Pi       | `1.7.0`   | npm package `@earendil-works/pi-coding-agent@1.7.0` (`.../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`, `#!/usr/bin/env node`, regular `package.json` at package root), or native Linux ELF64 under `~/.pi` or `~/.local` | Native ELF `/usr/bin/node` and `/usr/bin/env` for npm install; none for standalone ELF                                                               | `1.7.0`             |
| OpenCode | `2.4.3`   | Native Linux ELF64 binary only (npm wrappers and shell shims are refused)                                                                                                                                                                     | Root-owned native ELF `/usr/bin/sqlite3`                                                                                                             | `2.4.3`             |

Example per-user installs under `~/.local` (isolated prefixes, no `npm -g`):

```sh
umask 022
mkdir -p ~/.local/bin ~/.local/share

# Codex 0.172.0 (requires system /usr/bin/node, e.g. distro nodejs package)
npm install --prefix ~/.local/share/codex --no-audit --no-fund @openai/codex@0.172.0
ln -sfn ../share/codex/node_modules/@openai/codex/bin/codex.js ~/.local/bin/codex

# Pi 1.7.0 (npm layout also requires system /usr/bin/node)
npm install --prefix ~/.local/share/pi --no-audit --no-fund @earendil-works/pi-coding-agent@1.7.0
ln -sfn ../share/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js ~/.local/bin/pi

# OpenCode 2.4.3 (native ELF64 tarball; requires /usr/bin/sqlite3)
case "$(uname -m)" in
  x86_64)
    OPENCODE_ASSET="opencode-linux-x64.tar.gz"
    OPENCODE_SHA="1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7"
    ;;
  aarch64)
    OPENCODE_ASSET="opencode-linux-arm64.tar.gz"
    OPENCODE_SHA="6c7390a391917b0c241a1530b2efb40ac7255d9a2c49dd363f5c7dc8178adaeb"
    ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
curl -fsSLO "https://opencode.ai/files/bin/2.4.3/${OPENCODE_ASSET}"
printf '%s  %s\n' "$OPENCODE_SHA" "$OPENCODE_ASSET" | sha256sum -c -
tar -xzf "$OPENCODE_ASSET" -C ~/.local/bin opencode
chmod 0755 ~/.local/bin/opencode
```

Sign in from a terminal:

```sh
abx auth login codex --provider openai --mode device --profile work
abx auth verify codex
abx codex first-task
abx codex second-task
abx auth refresh first-task codex
abx auth revoke first-task codex
```

`abx auth login` always uses masked access; `--access` accepts only `masked`. To select a profile that already exists, use `abx auth set codex --provider openai --mode device --profile work`. Running boxes with renewable credentials get updates from a detached host process. `abx auth refresh <box> [agent]` forces a renewal and `abx auth revoke <box> [agent]` removes that box's binding. Other boxes keep theirs. OpenCode renews close to its native expiry, so a verification can wait for that window.

Pi and OpenCode follow the same pattern with `--mode chatgpt`:

```sh
abx auth login pi --provider openai --mode chatgpt --profile work
abx auth login opencode --provider openai --mode chatgpt --profile work
```

## Renewal after SSH logout on Linux

Run `abx auth status --box NAME` in the owning workspace after reconnecting. Add `--json` for the worker state, the last credential check and any known expiry. A running worker holds the box’s private renewal lock (mode `0600`) and spawns via `/proc/self/exe`. A successful delivery records when smolvm accepted the update. The ordinary `auth status <agent>` report describes configuration and template verification.

The worker polls once a minute for host logins and masked `pass://` bindings. Detached pass renewal uses the account’s default password store and GnuPG configuration. A box started with `PASSWORD_STORE_DIR`, `GNUPGHOME` or `XDG_CONFIG_HOME` set reports `session-store`. Use `abx auth refresh NAME AGENT` in that environment. A pass box already running at upgrade needs a foreground refresh or restart to establish its store. Keep the selected test or production entry accessible without an interactive pinentry.

If the worker loses provider access or cannot renew an expired host grant, it records the reason and stops the affected Linux box. Restore provider access and reopen the box. If logout kills the worker while the VM continues, status reports `not-running`. Stop the box if its last credential should no longer be usable, then reopen it from a session with provider access. An expired or rejected upstream credential may also require signing in again.

On a systemd host, the last logout can remove `/run/user/<uid>`, the user bus and agent sockets. If your provider needs the user manager between sessions, you or an administrator can run `loginctl enable-linger USER` where local policy permits it. A locked GPG agent can still require interactive access. With `KillUserProcesses=yes`, logind can terminate processes in the launching session’s scope even with lingering enabled (Ubuntu defaults to `KillUserProcesses=no`). abx starts a detached process and installs no service. [systemd login sessions](https://www.freedesktop.org/software/systemd/man/latest/pam_systemd.html) · [loginctl](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)

## Codex device login in the guest

Codex `openai/device` exists twice: as a host-managed login (masked) and as a login the guest keeps (global or local). When you select it with `abx auth set` and no `--profile`, you must say which with `--access`. Without it the command fails with `codex openai/device is available with more than one access route. Choose --access masked|global|local.`

For a login shared across boxes, start the official device flow inside a new box and finish consent in your browser. Exit the agent before handing the profile to another box.

```sh
abx auth set codex --provider openai --mode device --access global
abx codex first --auth-profile personal -- login --device-auth
abx codex first
abx stop first
abx codex second --auth-profile personal
```

For a login that stays on one box, run `abx codex solo --access local -- login --device-auth` and then `abx codex solo`. Codex stores the login in its Linux file store. The account or workspace may need device authentication enabled in OpenAI's settings. [Codex authentication](https://developers.openai.com/codex/auth/)

## Claude Code

For a subscription, sign in inside the box. A shared profile carries only the Claude subscription entry; other saved credentials, workspace approvals, transcripts and plugins stay with the box.

```sh
abx auth set claude --provider anthropic --mode login --access global
abx claude review --auth-profile personal -- auth login
abx claude review -- auth status
abx claude review
abx stop review
abx claude followup --auth-profile personal
```

For an independent subscription use `abx claude isolated --access local -- auth login`. For masked access use an Anthropic API key as shown above. [Claude Code authentication](https://code.claude.com/docs/en/authentication)

## Antigravity

For a consumer Google account, run the OAuth flow in the guest, open the link on your host, and paste the code into the guest terminal. Antigravity refreshes the login itself.

```sh
abx auth set agy --provider google --mode account --access local
abx agy google-work
```

To reuse the login across trusted boxes, choose a profile when you create the first box and sign in there. A box created without a profile keeps its own login. After you exit the agent, stop the box before opening the next one.

```sh
abx auth set agy --provider google --mode account --access global
abx agy task-a --auth-profile personal
abx stop task-a
abx agy task-b --auth-profile personal
```

An Antigravity named profile transfers only the Linux CLI's `antigravity-oauth-token` file. Conversations, settings and workspace trust stay with each box. On a clean stop `abx` writes the latest login back to the profile and removes the file from the guest. Running `/logout` in `agy` and stopping the box propagates the logout to the profile. If a return is interrupted, repeat `abx stop` on the owning box before switching; `abx ls --all` shows which box that is. Google may ask for consent again on a new VM. A Gemini API key (`--mode api-key`) is masked access instead.

## Cursor

Cursor keeps its browser login on the box's disk:

```sh
abx auth set cursor --provider cursor --mode login --access local
abx cursor cursor-task -- login
```

A Cursor box has no default network hosts. See [network.md](network.md).

## Where profiles live

```text
$ABX_HOME/profiles/host/<agent>/<profile>/                native host login (masked)
$ABX_HOME/profiles/guest/<agent>/<name>/profile.json      guest login profile (global)
$ABX_HOME/config.toml                                     saved selections and secret references
```

`$ABX_HOME` is `~/.abx` unless you set it. The profile directories and `config.toml` are outside the workspace and box directories, so no mounted path holds a credential. Each profile has a lock under `$ABX_HOME/locks/profiles/`.

A profile records its agent, provider, method, access and name, and `abx` checks that identity before releasing a credential. The files are user-only. The profile file holds a reusable credential while it is not checked out, and depends on host file permissions. While a box holds the profile, the guest owns the current credential and the guest user can read it. On a clean stop `abx` quiesces the guest, records the latest login, removes it from the guest and releases the reservation. After a crash the reservation stays with its owner; repeat `abx stop <owner>`. `--force` stops active guest processes.

| Agent       | Guest credential path                                         |
| ----------- | ------------------------------------------------------------- |
| Codex       | `/home/agent/.codex/auth.json`                                |
| Claude Code | `claudeAiOauth` in `/home/agent/.claude/.credentials.json`    |
| Antigravity | `/home/agent/.gemini/antigravity-cli/antigravity-oauth-token` |

A guest-readable profile authorizes one agent in one box with restricted networking. Local logins end with the box's disk. Provider background: [Pi configuration](https://github.com/earendil-works/pi/blob/b882d08f34f8a245c8d3ea8b057759e1b8b2054c/packages/coding-agent/docs/configuration.md), [Cursor authentication](https://cursor.com/docs/cli/reference/authentication), and [Google usage guidance](https://antigravity.google/docs/faq).
