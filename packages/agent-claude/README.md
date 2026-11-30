# @agent-box/agent-claude

Adapter for Claude Code. The contract is in [agent-api](../agent-api/README.md).

```ts
import { claude } from '@agent-box/agent-claude';
```

Installs `@anthropic-ai/claude-code` 2.1.332 from npm and launches `claude --dangerously-skip-permissions`. A new conversation passes `--session-id`. An existing one passes `--resume`. `conversationProbe` reads `~/.claude/projects/-work/<id>.jsonl` to decide which.

| Mode                    | Kind           | What it does                                                                                                                                                               |
| ----------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anthropic/api-key`     | `credential`   | `ANTHROPIC_API_KEY` for `api.anthropic.com`. The probe is one `claude --bare --print` turn on `claude-sonnet-5-5`, with tools, MCP, settings, and session persistence off. |
| `anthropic/login`       | `native-login` | `claude auth login` runs in the box. The shared profile file is `~/.claude/.credentials.json`.                                                                             |
| `anthropic/oauth-token` | `unsupported`  | Not available in a box.                                                                                                                                                    |

`transcripts` is `.claude/projects`, so the box keeps Claude's transcripts on the host. The CLI raises Claude's transcript retention in managed settings so the host copy is not deleted after 30 days.
