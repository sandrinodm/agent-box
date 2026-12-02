# @agent-box/auth

Decides which credentials a box may get, and resolves them on the host. It does not talk to a VM. Verification, host logins, and `$ABX_HOME/config.toml` live in `apps/cli/src/auth`.

```ts
import { parseSecretReference, selectCredentialBindings } from '@agent-box/auth';

const reference = parseSecretReference('op://Development/Anthropic/api-key');
```

| Scheme             | Stored as                                 |
| ------------------ | ----------------------------------------- |
| `keyring://`       | macOS Keychain, or `secret-tool` on Linux |
| `op://`            | 1Password reference                       |
| `pass://`          | `pass`                                    |
| `gopass://`        | `gopass`                                  |
| `sops://FILE#KEY`  | `sops`                                    |
| `systemd-creds://` | Linux only                                |

`storeKeyringSecret` prompts for a key and stores it with `security` on macOS or `secret-tool` on Linux.

`selectCredentialBindings(agents, network, selections, admits)` turns saved selections into bindings. It rejects offline networking, unsupported modes, modes that `admits` refuses, and conflicting endpoints. `resolveCredentialEnvironment` reads the secrets just before a VM starts.

Access routes are `masked`, `global`, and `local`. `parseAccess`, `selectionAccess`, `supportsAccess`, `selectedMode`, and `validateProfileName` work on those routes and on `AgentSelection`.

`loginReference` and `parseLoginReference` build `host-login://<client>/<profile>/<account>`. `client` is the agent id of the mode's `HostLoginClient`. `account` is the account the native client reported. The CLI owns the profile directories under `$ABX_HOME/profiles/host/<client>/<profile>/`.

`AuthError` carries a `code`.

Depends on [`agent-api`](../agent-api/README.md) and [`network`](../network/README.md). The user guide is [Authentication](https://sandrinodm.github.io/agent-box/authentication/access-modes/).
