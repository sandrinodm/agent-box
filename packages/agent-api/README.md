# @agent-box/agent-api

The contract every agent adapter implements, and the helpers those adapters share. It does not launch an agent.

```ts
import { guestJsonSetup } from '@agent-box/agent-api';

const argv = guestJsonSetup({
  path: ['.claude', 'settings.json'],
  update: { cleanupPeriodDays: 365 },
});
```

That builds the guest `merge-json` argv. The CLI links the real adapters in `apps/cli/src/agents.ts`. An agent is an adapter in this repo, not a plugin.

## Adapter

| Field                         | Meaning                                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`                          | `claude`, `codex`, `opencode`, `pi`, `agy`, or `cursor`.                                                              |
| `hosts`                       | HTTPS hosts used when no auth mode is selected. An empty list adds none, so a box with no other hosts starts offline. |
| `environment`                 | Guest environment for every launch.                                                                                   |
| `transcripts`                 | Optional directory below the guest home. The box links it into the host-backed transcript share.                      |
| `install`                     | `npm`, `tarball`, or `directory-tarball`, with a pinned version and, for tarballs, a digest.                          |
| `executable`                  | Absolute guest path, only when the agent has its own launcher.                                                        |
| `launch(args, conversation?)` | Guest command line. Returns `string[]`.                                                                               |
| `conversationProbe(id)`       | Optional guest command. Exit 0 means saved dialogue, 1 means no file, 3 means an unused transcript.                   |
| `authModes`                   | One entry per provider and login method.                                                                              |
| `defaultAuthMode`             | Optional `mode` that `abx auth set` picks without `--mode`. Without it, `--mode` is required.                         |
| `connectors`                  | Optional account connectors: the modes that can load them, the extra hosts, and the environment that keeps them off.  |

| `kind`         | Who holds the login                                                                 |
| -------------- | ----------------------------------------------------------------------------------- |
| `credential`   | The host holds a static secret. smolvm substitutes it for one endpoint.             |
| `host-login`   | A native Mac client (`codex`, `pi`, or `opencode`) signs in and renews.             |
| `native-login` | The agent signs in inside the guest.                                                |
| `unsupported`  | A route the agent has upstream that a box cannot use. `detail` says what to choose. |

A mode may also declare `hosts`, `environment`, `guestArgs`, and `prepareGuest`. `prepareGuest` runs before the agent and aborts the launch if it fails. An `AuthProbe` is one bounded model turn used by `abx auth verify`.

## Host login

A `HostLoginClient` names its `agent`, login arguments, environment, pinned `--version` output, optional extra `trustedRoots` below the user's home, and how it reads a grant. It receives `capture`, `captureProgram`, `readDatabase`, `readPrivateJson`, and `assertPrivateDatabase` from the CLI. A client does not read files or spawn processes itself. An agent has at most one host-login mode.

`guestJsonSetup` builds the guest command that merges a JSON file. `GUEST_HOME`, `ANTHROPIC_HOST`, `OPENAI_HOST`, `bindsCredential`, and `connectorsActive` are the values several adapters repeat. `@agent-box/agent-api/testing` exports `runGuestScript`.

## Adding an agent

1. Create `packages/agent-<name>` with a `package.json` like the others and export one `AgentAdapter`.
2. Add the name to `AgentName` in `src/contract.ts`.
3. Depend on the package from `apps/cli`, run `pnpm install`, and add the adapter to `apps/cli/src/agents.ts`.
4. Add a label in `apps/cli/src/commands/wizard/model.ts`.
5. If it needs a host login, export a `HostLoginClient` whose `agent` is the adapter id and set it on that mode.
6. Run `pnpm run check`, `pnpm run test`, and `make`.

`abx image build` and `abx help` pick the agent up from `agents.ts`. Each adapter README says what is specific to that agent: [claude](../agent-claude/README.md), [codex](../agent-codex/README.md), [opencode](../agent-opencode/README.md), [pi](../agent-pi/README.md), [agy](../agent-agy/README.md), [cursor](../agent-cursor/README.md).
