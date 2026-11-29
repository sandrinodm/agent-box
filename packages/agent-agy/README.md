# @agent-box/agent-agy

Adapter for Antigravity (`agy`). The contract is in [agent-api](../agent-api/README.md).

```ts
import { agy } from '@agent-box/agent-agy';
```

Installs the pinned 1.5.17 Linux arm64 tarball from `storage.googleapis.com`, checked against a SHA-512 digest, and launches `agy --dangerously-skip-permissions`. A resumed conversation adds `--conversation <id>`.

`hosts` is empty. A box with no `google/account` or `google/api-key` selection starts with networking off, unless you pass `--allow`.

| Mode | Kind | What it does |
| --- | --- | --- |
| `google/account` | `native-login` | Google OAuth runs in the guest, with `ANTIGRAVITY_REMOTE_OOB_AUTH=1` so the code can be pasted into the terminal. The login file is `~/.gemini/antigravity-cli/antigravity-oauth-token`. |
| `google/api-key` | `credential` | `GEMINI_API_KEY` for `generativelanguage.googleapis.com`, with a probe. `prepareGuest` selects the Gemini provider. |
| `google/enterprise` | `unsupported` | Not available in a box. |
