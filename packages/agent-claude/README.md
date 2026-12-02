# @agent-box/agent-claude

Adapter for Claude Code. The contract is in [agent-api](../agent-api/README.md).

```ts
import { claude } from '@agent-box/agent-claude';
```

Installs `@anthropic-ai/claude-code` 2.1.334 from npm and launches `claude --dangerously-skip-permissions`. A new conversation passes `--session-id`. An existing one passes `--resume`. `conversationProbe` reads `~/.claude/projects/-work/<id>.jsonl` to decide which.

| Mode                    | Kind           | What it does                                                                                                                                                               |
| ----------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anthropic/oauth-token` | `credential`   | The default. `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` for `api.anthropic.com`. The probe is the API-key turn without `--bare`, which ignores the token.         |
| `anthropic/api-key`     | `credential`   | `ANTHROPIC_API_KEY` for `api.anthropic.com`. The probe is one `claude --bare --print` turn on `claude-sonnet-5-5`, with tools, MCP, settings, and session persistence off. |
| `anthropic/login`       | `native-login` | `claude auth login` runs in the box. The shared profile file is `~/.claude/.credentials.json`.                                                                             |

`connectors` covers claude.ai connectors. They stay off (`ENABLE_CLAUDEAI_MCP_SERVERS=false`) unless the user turns them on, and only `anthropic/login` can load them, because tokens from `claude setup-token` and API keys lack the `user:mcp_servers` scope. When they are on for that mode, the box also allows `mcp-proxy.anthropic.com`.

`transcripts` is `.claude/projects`, so the box keeps Claude's transcripts on the host. The CLI raises Claude's transcript retention in managed settings so the host copy is not deleted after 30 days.
