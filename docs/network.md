# Network

A box has one of two network policies, chosen when it is created and never changed afterwards.

| Mode         | What the guest can reach                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `off`        | Nothing. No hosts and no credential bindings.                                                                                                                                                                                  |
| `restricted` | The exact hostnames in the policy, over smolvm's restricted network backend. Private, loopback, link-local, multicast and other reserved address ranges, IPv4 and IPv6, are denied even if an allowed name resolves into them. |

`abx net [box]` prints the mode and hosts of a box. Before it starts, stops or renews credentials for a box, `abx` reads what smolvm reports for the machine (network flag, hosts, credential bindings, ports, and host mounts, of which a box may have only its transcript share) and refuses if it differs from the policy saved in the box state.

## How the policy is chosen

When a box is created the allowed hosts are the union of:

- the endpoints of each granted agent, and
- every `--allow HOST` you pass.

The endpoints of an agent depend on its saved or requested login:

- With a host-managed login or API key, the agent's credential endpoint (for example `api.anthropic.com`) plus any extra hosts the mode needs.
- With a guest login, the hosts that login needs (for Claude, Anthropic plus `claude.ai`, `claude.com` and `platform.claude.com`).
- With no saved login, the agent's default hosts. Claude, Codex, OpenCode and Pi declare theirs. Cursor and Antigravity (`agy`) declare none.

`--net` overrides the mode. Without it, the box is `restricted` when the list is not empty and `off` otherwise. So a plain `abx shell` box starts offline, and so does a Cursor or Antigravity box until a login is chosen. Save one with `abx auth set` before creating the box, or pass `--access local` at launch (see [authentication.md](authentication.md)); `--allow` also gives them hosts. The network cannot be changed after creation, so an offline box that needs a login has to be removed and created again.

`--net off` cannot be combined with `--access` or `--auth-profile`, and an offline box cannot have `--allow` hosts. An offline box ignores saved credential selections. An offline box can still run an installed agent locally:

```sh
abx codex version-check --net off -- --version
```

## Host rules

Hosts are exact DNS names. Ports, paths, wildcards and IP addresses are rejected. A credential binding must name a host that is on the list. smolvm swaps the real credential in for the handle the guest holds, and only on requests to that host.

## Limits

The policy filters by name and address. In early testing on smolvm 1.37.0, a guest could reach other sites that share a CDN address with an allowed host by resolving them itself; that behavior was not re-tested for the current CLI. Treat `restricted` as a strong filter, not as proof against a guest that is trying to reach a specific CDN-hosted site.

There is no command to list denied requests or to change the hosts of an existing box.
