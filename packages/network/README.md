# @agent-box/network

Network policy for a box: what is allowed, how that becomes a smolvm machine spec, and how to check that a running machine still matches it.

```ts
import { networkPolicy } from '@agent-box/network';

const policy = networkPolicy('restricted', ['api.anthropic.com']);
```

| Mode         | Hosts                       | Result                                                             |
| ------------ | --------------------------- | ------------------------------------------------------------------ |
| `off`        | None                        | The machine starts offline.                                        |
| `restricted` | One or more exact DNS names | Those names are allowed. Ports, paths, and wildcards are rejected. |

`machineNetwork` adds the denied private and local address ranges to a restricted spec. A binding whose host is not in the allowed list is rejected.

`verifyNetwork(backend, status, policy, bindings, mounts)` compares the machine smolvm reports with the recorded policy and throws on any difference. `mounts` is the read-write host share the box expects, which is its `transcripts/` directory. Anything else shared with the host fails. `assertBindings` is the binding half of that check.

The CLI calls `verifyNetwork` when it opens, stops, or renews a box, and when it verifies a credential. What the modes mean for a user is in [Network policy](https://sandrinodm.github.io/agent-box/network/policy/).

Depends on [`smolvm`](../smolvm/README.md). Used by [`auth`](../auth/README.md), [`images`](../images/README.md), and the CLI. `@agent-box/network/testing` exports `expectedNetEvidence`.
