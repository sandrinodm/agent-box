# @agent-box/agent-opencode

Adapter for OpenCode. The contract is in [agent-api](../agent-api/README.md).

```ts
import { opencode } from '@agent-box/agent-opencode';
```

Installs the pinned 2.4.3 Linux tarball from `opencode.ai`, checked against a SHA-256 digest, and launches `opencode --auto`.

| Mode                | Kind          | What it does                                     |
| ------------------- | ------------- | ------------------------------------------------ |
| `anthropic/api-key` | `credential`  | Host-held Anthropic key.                         |
| `openai/api-key`    | `credential`  | Host-held OpenAI key.                            |
| `openai/chatgpt`    | `host-login`  | Owner `opencode`. The client is `host-login.ts`. |
| `openai/login`      | `unsupported` | Not available in a box.                          |

Each mode gets its own `XDG_DATA_HOME` in the guest home and its own `OPENCODE_CONFIG_CONTENT`, so a box with several providers keeps them apart. The adapter turns off OpenCode's project config and model-list fetch. `guest-auth.ts` writes the ChatGPT connection into the guest before launch. Every mode has a probe that checks a one-turn JSON event stream for the expected reply.
