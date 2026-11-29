# @agent-box/agent-codex

Adapter for Codex. The contract is in [agent-api](../agent-api/README.md).

```ts
import { codex } from '@agent-box/agent-codex';
```

Installs `@openai/codex` 0.172.0 from npm and launches `codex --dangerously-bypass-approvals-and-sandbox`. That pin is also the version the Mac `codex` CLI must report for a host-managed login. The CLI compares the two exactly.

| Mode             | Kind           | What it does                                                                                        |
| ---------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `openai/api-key` | `credential`   | Host-held API key, with an adapter probe in `auth-probe.ts`.                                        |
| `openai/device`  | `host-login`   | The Mac signs in and renews. The guest gets a handle in `ABX_CODEX_ACCESS_TOKEN` for `chatgpt.com`. |
| `openai/device`  | `native-login` | `codex login --device-auth` runs in the box and stores `~/.codex/auth.json`.                        |
| `openai/login`   | `unsupported`  | Not available in a box.                                                                             |

`abx auth status codex` lists both `openai/device` routes. `--access` tells them apart. `guest-auth.ts` prepares the guest for the host-login route. `host-login.ts` is the Mac-side client. `transcripts` is `.codex/sessions`, which the box keeps on the host.
