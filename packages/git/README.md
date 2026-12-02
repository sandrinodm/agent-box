# @agent-box/git

The host side of the Git boundary. Code goes into a box as a bundle and comes back as a bundle. Nothing here runs Git on files the guest can write.

```ts
import { findRepository, reviewCandidate, landCandidate } from '@agent-box/git';

const repo = findRepository(process.cwd());
```

`findRepository` and `inspectRepository` locate a checkout. `taskRef` names the guest branch `agent/<box>`. `createBaseBundle` packs the current commit for a new box. `MAX_BUNDLE_BYTES` is 128 MiB.

`reviewCandidate(repo, stagingPath, request)` imports the guest bundle into a host-owned staging repository, validates the tree, and returns the diff, the stat, and any execution-sensitive paths. It saves the reviewed commits and the destination tip.

`landCandidate(repo, stagingPath, request)` applies that review as `fast-forward`, `merge`, or `squash`. It refuses when the review does not match the current candidate, destination branch, or mode. If either branch moves, review again.

`GitError` carries a `code`. This package does not print `abx` command names.

Git runs at `/usr/bin/git`. Scratch directories are mode `0700` under the OS temporary directory. On Linux, a tmpfs scratch directory means the bundle is eating memory. Set `TMPDIR` to a disk-backed directory to avoid that. The CLI wires this up in `apps/cli/src/boxes/git.ts` and `landing.ts`.

Depends on [`host-platform`](../host-platform/README.md). The user-facing rules are in [Review and land](https://sandrinodm.github.io/agent-box/git-workflow/review-and-land/).
