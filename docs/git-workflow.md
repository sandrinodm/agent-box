# Git workflow

A box started from a Git checkout works on its own branch, and its commits come back to your checkout only through `abx diff` and `abx land`.

## Git boxes and scratch boxes

|                   | Git box                                         | Scratch box                                    |
| ----------------- | ----------------------------------------------- | ---------------------------------------------- |
| Created from      | A Git checkout with at least one commit         | Any directory, or any checkout with `--no-git` |
| `/work` starts as | The current commit, on the branch `agent/<box>` | Empty                                          |
| Scope             | All boxes of the repository                     | The exact current directory                    |
| `diff`, `land`    | Yes                                             | No                                             |

Outside a Git checkout, `abx` uses scratch boxes without being asked. In a checkout, `--no-git` selects them. Files in your host directory are never copied into a scratch box and nothing is copied out automatically.

A scratch box keeps its disk when stopped. Reopen it by name from the same directory, or from anywhere with `-C DIR`. `abx ls --all` lists the boxes of every workspace.

Boxes belong to a workspace, which a marker file in the folder identifies: `.git/abx/workspace.json` in a checkout and `.abx/workspace.json` in a scratch folder. Moving or renaming the folder keeps its boxes. With `--no-git` inside a checkout, the scratch marker is written to the working tree as an untracked `.abx/` directory, and `abx` does not edit `.gitignore`. Copying a folder copies its marker, and `abx` then warns that the copy shares a workspace with the original. Run `abx workspace new` in the copy for an empty workspace, or `abx workspace link --force` to move the boxes there. See [reference.md](reference.md#workspaces).

```sh
abx shell --no-git --agents claude -- sh -c 'echo hello > /work/note'
abx stop --no-git
abx shell --no-git -- cat /work/note
```

## The round trip

```sh
abx shell fix-auth -- git branch --show-current
abx shell fix-auth
```

The first command creates the box if needed and prints `agent/fix-auth`. The second opens an interactive shell in `/work` as the guest's `agent` user. Commit there. Uncommitted guest changes are not landed. Press Ctrl-\\ to detach. Running the same command reattaches.

On the host, from the checkout:

```sh
abx diff fix-auth
abx land fix-auth
abx stop fix-auth
```

`abx diff` imports the guest's commits into a staging repository that only the host writes, then prints the patch on stdout and a summary on stderr. It shows the commits that will enter your branch, including a path that one commit adds and another removes. `abx land` applies exactly what the last `diff` of that box showed. If the guest branch, your branch or the landing mode has changed since, `land` refuses and tells you to run `abx diff` again. Let `diff` finish before you land.

`abx` never runs Git commands against files the guest can write. The guest's work arrives as a bundle and is checked as a tree before it is shown.

## Landing modes

| Mode                   | Review with         | Land with           | Result                                                                                |
| ---------------------- | ------------------- | ------------------- | ------------------------------------------------------------------------------------- |
| fast-forward (default) | `abx diff`          | `abx land`          | Your branch moves to the guest's tip. Use `--merge` when the histories have diverged. |
| merge                  | `abx diff --merge`  | `abx land --merge`  | A merge commit for divergent history.                                                 |
| squash                 | `abx diff --squash` | `abx land --squash` | The final tree is staged in your checkout and you commit it yourself.                 |

Review and land must use the same mode. `abx diff --stat` prints a diffstat instead of the patch. `land` also refuses when the destination has tracked or staged changes, or when the change overlaps worktree paths that already exist.

## Execution-sensitive paths

`land` refuses a change that touches a path that can run code on your machine, and lists the paths. Review them, then repeat the command with `--allow-executable`:

```sh
abx land fix-auth --allow-executable
```

A path counts when it is executable (mode `100755`) on either side, when any directory in it is one of `.abx`, `.claude`, `.codex`, `.github`, `.husky`, `.idea`, `.vscode`, `.circleci` or `.buildkite`, or when its file name (case-insensitive, at any depth) is one of: `.envrc`, `.mcp.json`, `.npmrc`, `.gitattributes`, `.lfsconfig`, `.gitmodules`, pre-commit and GitLab CI config, `AGENTS.md`, `CLAUDE.md`, `package.json`, `Makefile`, `justfile`, `Jenkinsfile`, `bunfig.toml`, `mise.toml`, `lefthook` config, `.lintstagedrc*`, `.yarnrc*` and `*.config.{js,ts,mjs,cjs,mts,cts}`. The list is in `packages/git/src/changes.ts`.

## Removing a box

`abx stop` keeps a box's disk. `abx rm <box>...` deletes the machine and the staging repository, then archives the box.

Without `--force`, `rm` refuses:

- a running box. Stop it first.
- a Git box whose task branch holds commits that were neither in its base nor landed with `abx land`. Checking a stopped Git box starts it briefly and stops it again.
- a box whose machine is missing, because its commits cannot be checked.

`rm` moves the box directory, with its `box.json` and agent transcripts, from `boxes/<box>-<id8>/` to `archive/<box>-<id8>/` in the workspace directory under `$ABX_HOME/workspaces`, and prints the path of the archived `transcripts/`. It never deletes transcripts. A later box with the same name gets a new directory. The archive is untrusted guest output like any other `transcripts/` directory: read it without following symlinks.

`--force` stops a running box, skips the commit check and also archives a box whose machine is missing (see [troubleshooting.md](troubleshooting.md#removing-boxes)). `rm` does not check uncommitted guest changes or the files of a scratch box. With several names, each failure is reported and the exit status is 1.

## Choosing a checkout

`abx` finds the repository from the current directory. Use `-C DIR` to act from another directory: `abx -C ~/src/app diff fix-auth`.
