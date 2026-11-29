# @agent-box/agent-pi

Adapter for Pi (`@earendil-works/pi-coding-agent`). The contract is in [agent-api](../agent-api/README.md).

```ts
import { pi } from '@agent-box/agent-pi';
```

Installs version 1.7.0 from npm and launches `pi`. Anthropic mode uses `claude-sonnet-5-5`. OpenAI API-key and ChatGPT modes use `gpt-6.2-sol`.

| Mode                 | Kind                     | Guest directory     |
| -------------------- | ------------------------ | ------------------- |
| `anthropic/api-key`  | `credential`             | `.abx-pi-anthropic` |
| `openai/api-key`     | `credential`             | `.abx-pi-openai`    |
| `openai/chatgpt`     | `host-login`, owner `pi` | `.abx-pi-chatgpt`   |
| `openai-codex/login` | `unsupported`            |                     |

Each mode sets `PI_CODING_AGENT_DIR` to that directory. The OpenAI modes write a `models.json` there with `guestJsonSetup`. The two OpenAI base URLs differ by a trailing slash on purpose. See the comment in `src/index.ts`. The host-login client is `host-login.ts`. All modes share one probe that checks Pi's JSON event stream for a settled turn with the expected reply.
