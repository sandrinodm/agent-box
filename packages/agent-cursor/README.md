# @agent-box/agent-cursor

Adapter for the Cursor CLI. The contract is in [agent-api](../agent-api/README.md).

```ts
import { cursor } from '@agent-box/agent-cursor';
```

Installs the pinned `2026.11.22-e9042b2` Linux arm64 bundle from `downloads.cursor.com` (`directory-tarball`, SHA-256) and puts a launcher at `/usr/local/bin/cursor`. It launches that path with `--disable-auto-update`.

`hosts` is empty. Without a saved `cursor/login` selection a Cursor box starts with networking off, unless you pass `--allow`.

| Mode             | Kind           | What it does                                                                                       |
| ---------------- | -------------- | -------------------------------------------------------------------------------------------------- |
| `cursor/login`   | `native-login` | Stores tokens in the box. `prepareGuest` writes the CLI config and a private credential directory. |
| `cursor/api-key` | `unsupported`  | The CLI exchanges a key for reusable guest tokens, so the key cannot stay on the host.             |
