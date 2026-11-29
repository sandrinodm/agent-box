# Documentation

Start with the [root README](../README.md) for what `abx` is and a first box.

## Guides

| Document                                 | Read it to                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [authentication.md](authentication.md)   | Choose an access route and set up a login for each agent.                                                  |
| [network.md](network.md)                 | Understand which hosts a box can reach and why a box starts offline.                                       |
| [git-workflow.md](git-workflow.md)       | Review, land and delete the work of a Git box, and use scratch boxes.                                      |
| [agents.md](agents.md)                   | Drive `abx` from a script or a coding agent: discovery, readiness, headless runs, exit codes, error codes. |
| [troubleshooting.md](troubleshooting.md) | Fix an error by its code or message.                                                                       |

## Reference and internals

| Document                                                                  | Contents                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [reference.md](reference.md)                                              | Every command and option, JSON output and error codes, workspaces, exit codes, environment variables, files on the host. |
| [architecture.md](architecture.md)                                        | Package graph, CLI layout, box lifecycle, state and locks, image build, auth verification.                               |
| [../CONTRIBUTING.md](../CONTRIBUTING.md)                                  | Development setup, test tiers, adding a command or an agent.                                                             |
| [../apps/cli/README.md](../apps/cli/README.md) and `packages/*/README.md` | One README per workspace member.                                                                                         |

## Design

These are plans written before or during the build. They are not the current behavior. Each starts with a table of what shipped.

| Document                                       | Contents                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [design/app-design.md](design/app-design.md)   | A desktop companion app. Deferred.                                                                      |
| [design/task-design.md](design/task-design.md) | Proposed durable agent tasks, including submission, disconnected execution, cancellation, and recovery. |

## Archive

Historical notes that are not maintained and use syntax that no longer exists.

| Document                                                   | Contents              |
| ---------------------------------------------------------- | --------------------- |
| [archive/docker-in-docker.md](archive/docker-in-docker.md) | A Docker-in-box plan. |
