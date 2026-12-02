# @agent-box/agent-agy

Adapter for Antigravity (`agy`). The contract is in [agent-api](../agent-api/README.md).

```ts
import { agy } from '@agent-box/agent-agy';
```

Installs the pinned 1.5.21 Linux arm64 tarball from `storage.googleapis.com`, checked against a SHA-512 digest, and launches `agy --dangerously-skip-permissions`. A resumed conversation adds `--conversation <id>`.

`hosts` is empty. A box with no `google/account` or `google/api-key` selection starts with networking off, unless you pass `--allow`.

| Mode                | Kind           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `google/account`    | `native-login` | Warning: Antigravity's terms allow the unmodified `agy` CLI to run under another tool, but forbid using Antigravity credentials such as OAuth tokens in third-party software, and Google staff on its developer forum have called wrapping `agy` unsupported on consumer plans. A violation can suspend Antigravity access (not the Google account), with an appeal. Prefer `google/api-key`. The login still runs in the guest (`ANTIGRAVITY_REMOTE_OOB_AUTH=1`) and is stored in `~/.gemini/antigravity-cli/antigravity-oauth-token`. |
| `google/api-key`    | `credential`   | `GEMINI_API_KEY` for `generativelanguage.googleapis.com`, with a probe. `prepareGuest` selects the Gemini provider.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `google/enterprise` | `unsupported`  | Not available in a box.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
