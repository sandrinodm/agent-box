# Docker inside agent-box boxes — plan

> [!NOTE]
> **Historical.** This note is kept for reference and is not maintained. **Status: Stage A
> retired.** The project adopted **smolvm** microVMs (Stage B below) as the sole backend. Stage A (OrbStack sidecar + Docker API policy
> proxy) is shelved; this document is kept for the empirical spike measurements in sections 2 and 4.

Agents need Docker for real work: testcontainers in test suites, `docker compose` for local
stacks, and image builds. This plan explains which approaches are safe on a Mac with OrbStack,
what was tested, and how agent-box will support Docker in two stages.

## 1. The constraint

Every OrbStack container, and every OrbStack "machine", runs on **one shared Linux VM**, and that
VM mounts your Mac's files. Anything that gets root in that VM can read and write your Mac home
directory. So Docker inside a box is safe only if the agent can never obtain root-equivalent
power in the OrbStack VM.

## 2. What was tested (2026-11-24, OrbStack 2.2.5, kernel 7.2.12-orbstack)

| Approach                                                           | Result                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mount the host Docker socket into the box                          | Not tested further: any socket user can start a privileged container, which is the next row                                                                                                                                                                                                                                                                                                              |
| Privileged `docker:dind` container                                 | Works (`hello-world` runs), **and** `docker run --privileged --pid=host alpine nsenter -t 1 -m ls /Users` lists `/Users/<you>`: full access to the Mac                                                                                                                                                                                                                                                   |
| Unprivileged `docker:dind`                                         | Fails: `mount: permission denied`                                                                                                                                                                                                                                                                                                                                                                        |
| OrbStack `--isolated --isolate-network` machine with Docker inside | Machine is created in ~10 s and hides `/Users`, but its root has **all capabilities, no user namespace** (`uid_map 0 0 4294967295`), sees the VM disk `/dev/vda`, and can write `/proc/sys/kernel/core_pattern`. Those are the preconditions for well-known escapes to the VM; an actual escape wasn't attempted. Debian's Docker also fails to start containers there (`BPF_PROG_ATTACH not supported`) |

Conclusions:

- Host socket, privileged DinD and OrbStack machines are **rejected**: each one hands the agent
  the whole Mac.
- Sysbox (an unprivileged DinD runtime) wasn't tested. It has to be installed into the VM that runs
  the containers, and OrbStack manages that VM and its kernel itself, so it's set aside unless
  OrbStack documents support for it.
- What remains: (A) keep the agent away from the daemon's power with a policy proxy, or (B) give
  every box its own kernel, so a privileged daemon inside it is contained by the VM.

## 3. Stage A — per-box sidecar daemon behind an API policy proxy (OrbStack)

Isolation level: **close to the box itself, but not equal.** Nested containers get no more power
than the box (shared kernel, no extra privileges). The weak point is the sidecar: it runs as a
privileged OrbStack container, so a chain of "escape a nested container" plus "become root inside
the sidecar" would reach the OrbStack VM and the Mac. The rootless daemon and the policy proxy
make each link of that chain harder; they don't remove it. Good for testcontainers and compose on
your own repos; use Stage B for untrusted code.

```
box (unprivileged) ──DOCKER_HOST=tcp://docker:2375──▶ policy proxy ──unix socket──▶ dockerd (sidecar)
        │                                                  │                        │
        └──────────── internal network <box>-net ──────────┴── nested containers ───┘
```

### Components

1. **Sidecar daemon**: one `docker:dind-rootless` container per box that needs Docker, created
   and removed with the box. It must run privileged to start, but the daemon itself runs as a
   non-root user in a user namespace, so nested containers are user-namespaced too (defence in
   depth). The agent never gets a shell in the sidecar, and its socket isn't reachable by the box
   directly.
2. **Policy proxy** (`packages/docker-policy`, Effect HTTP server): the only Docker endpoint the box
   sees. It speaks the Docker Engine API, forwards allowed calls to the sidecar's socket, and
   rejects everything else with a clear error message naming the rule. It also streams `attach`,
   `logs` and `exec` (hijacked HTTP upgrade) through untouched.
3. **Image cache**: a pull-through registry mirror on the host (one `registry:2` container) shared
   by all sidecars, so each new box doesn't redownload images. The sidecar's data root lives in a
   per-box volume removed with the box.

### Policy (deny by default on `POST /containers/create`, `/build`, `/exec`, `/networks`, `/volumes`)

| Field                                                                                | Rule                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HostConfig.Privileged`, `CapAdd`, `Devices`, `DeviceRequests`, `DeviceCgroupRules`  | must be empty/false                                                                                                                                                                                                            |
| `HostConfig.Binds`, `Mounts` of type `bind`                                          | denied, except paths under the box's repo. The box's repo lives in a per-box volume that is mounted in both the box and the sidecar at the same path, so `-v $PWD:/app` from a test or compose file resolves to the same files |
| `Mounts` of type `volume`/`tmpfs`                                                    | allowed                                                                                                                                                                                                                        |
| `PidMode`, `IpcMode`, `UTSMode`, `UsernsMode`, `CgroupnsMode` = `host`               | denied                                                                                                                                                                                                                         |
| `NetworkMode` = `host` or `container:<sidecar>`                                      | denied                                                                                                                                                                                                                         |
| `SecurityOpt` containing `unconfined`, `Sysctls`, `Runtime`                          | denied                                                                                                                                                                                                                         |
| `/build` with `security.insecure` / `network.host` entitlements, `/session` extras   | denied                                                                                                                                                                                                                         |
| `/plugins/*`, `/swarm/*`, `/nodes/*`, `/secrets`, `/configs`, `/system/df` mutations | denied                                                                                                                                                                                                                         |
| Images                                                                               | any by default; optional allowlist per repo                                                                                                                                                                                    |
| Resources                                                                            | `Memory`/`NanoCpus` capped at the box's own limits; container count capped                                                                                                                                                     |

Every decision is logged (`agent-box docker log <name>`).

### Networking

- The sidecar sits on the box's internal network, so nested containers get the same egress rules
  as the box (M5's proxy). Otherwise Docker would be a way around the allowlist.
- testcontainers connects to mapped ports on the Docker host: set `TESTCONTAINERS_HOST_OVERRIDE`
  to the sidecar's hostname in the box.
- Ryuk (testcontainers' reaper) mounts the Docker socket, which the policy denies: set
  `TESTCONTAINERS_RYUK_DISABLED=true`. The box's sidecar is removed with the box, which cleans up
  anyway.
- Compose `ports:` publish on the sidecar; `agent-box ports` lists them as `<sidecar>.orb.local`
  URLs so you can open them from the Mac.

### Steps

1. Spike: dind-rootless sidecar on an internal network; run the Frontier repo's testcontainers
   suite (`@testcontainers/postgresql`) from a box through a pass-through proxy. Measure startup
   (target: sidecar ready in under 3 s with a warm image).
2. Implement the policy proxy with the table above; unit tests per rule with recorded API
   payloads from `docker run`, `docker compose up`, `docker build` and testcontainers.
3. Escape tests (integration): each of these must be rejected, and the Mac's `/Users` must stay
   unreachable: `--privileged`, `-v /:/host`, `--pid=host`, `--cap-add SYS_ADMIN`,
   `--device /dev/vda`, `--security-opt seccomp=unconfined`, `--network host`,
   `docker build --allow security.insecure`, mounting the sidecar's own socket.
4. `agent-box new <name> --docker` and a repo-level `docker: true` in `.agent-box.json`;
   `agent-box rm` removes the sidecar and its volume.
5. Registry mirror and shared cache.

Effort: ~1 week. Main risk: a Docker API path the policy forgets. Mitigation: allowlist endpoints
and fields instead of denylisting, and keep the escape suite in CI.

## 4. Stage B — a VM per box (kernel boundary)

Isolation level: **a separate kernel per box.** Inside the VM, Docker can run privileged
normally, because escaping the container only reaches that box's VM, which holds nothing but the
worktree mount. This is also the stronger home for untrusted repos and the PR watcher.

This is the second implementation of `SandboxRuntime` (the interface from the main plan), so the
CLI, terminal handoff, sessions and mounts stay the same; only the runtime layer changes.

### Spike result: smolvm 1.37.0 (2026-11-24, M4 Pro, macOS 27.2.1)

Installed from the release tarball (checksum from the Homebrew formula) into
`~/.local/opt/smolvm-1.37.0`, because `brew install` refused with outdated Command Line Tools.
Machine created with `--net-backend virtio-net`, 4 vCPU, 4 GiB, a 20 GiB storage disk, Alpine
with `docker` and `docker-cli-compose` installed by the Smolfile `init`.

| Check                                                                                                     | Result                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker inside                                                                                             | ✓ Docker 29.9.3, overlay2, cgroup v2 (guest kernel 6.18.60)                                                                                                                                          |
| Nested `docker run` with bridge network, `docker build`, compose with a published port (nginx + postgres) | ✓ all work                                                                                                                                                                                           |
| testcontainers (Node, `@testcontainers/postgresql`, Ryuk on)                                              | ✓ Postgres up and queried in 3.7 s                                                                                                                                                                   |
| Privileged nested container, `nsenter -t 1`                                                               | lands in the VM: no `/Users`, only the VM's own disks                                                                                                                                                |
| Host shares the VM has by default                                                                         | its root (`/oldroot`) and two `attach` folders over virtiofs; writes are refused **even after guest root remounts them rw**, and from a privileged nested container (read-only enforced on the host) |
| Egress allowlist (`--allow-host example.com`) seen from a nested container                                | allowed host ✓; other hosts, a raw IP, Docker Hub and the Mac via the gateway all blocked; **DNS for unlisted names refused by smolvm's resolver**; every denial listed by `machine egress-events`   |
| TTY via `smolvm machine exec -it`                                                                         | every key arrives immediately (Ctrl-P too: no detach-key trap), live resize ✓, exit code ✓                                                                                                           |
| `exec true` latency                                                                                       | 28–44 ms                                                                                                                                                                                             |
| Create / first start with `init` / stop / warm start                                                      | 0.1 s / 14.8 s / 45 ms / 0.2 s                                                                                                                                                                       |
| Warm VM start → `dockerd` ready                                                                           | 0.82–0.85 s; nested container from a cached image 356 ms                                                                                                                                             |
| On-disk size with a few images                                                                            | 943 MB                                                                                                                                                                                               |

Gotchas found, to handle in the runtime layer:

1. **Start daemons with `setsid`.** When an `exec` session ends, smolvm kills its child
   processes; a `dockerd &` started that way loses its containerd and hangs.
2. **`/var/run` survives restarts.** A stale `/var/run/docker/containerd/containerd.pid` makes
   `dockerd` exit ("process with PID N is still running") because PIDs are reused after boot.
   Delete `docker.pid` and `containerd.pid` before starting, or mount a tmpfs on `/run`.
3. Docker's data must live on the ext4 storage disk (`/storage` bind-mounted onto
   `/var/lib/docker` and `/var/lib/containerd`), as the official example says.
4. Network rules are set at create time or with `machine update` on a stopped machine; image
   pulls need the registries in the allowlist (or a pull-through mirror).

Second round (same day):

| Check                                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credential substitution (`--credential NAME=ENV@host`)     | the guest only ever sees `SMOL_PLACEHOLDER_…`; TLS to the bound host is intercepted with a per-machine CA (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` set in the guest); the real value was sent to the bound host (host log: "credential value removed from a response body"), and **smolvm scrubs the value back out of responses**, so an echoing server can't leak it into the VM; an allowed but unbound host got only the placeholder |
| Claude Code 2.1.331 with a placeholder `ANTHROPIC_API_KEY` | Claude accepts the placeholder and sends it to `api.anthropic.com` through the interceptor (with the host value unset, smolvm refuses with `credential unavailable: env_unset`, as designed); not yet run with a real key or an OAuth token                                                                                                                                                                                             |
| Claude Code as root                                        | refuses `--dangerously-skip-permissions` unless `IS_SANDBOX=1`; run as a normal user (`-u node`) instead                                                                                                                                                                                                                                                                                                                                |
| dtach through `smolvm machine exec -it`                    | identical to the Docker chain: Ctrl-P/Ctrl-Z ✓, resize ✓, Ctrl-\ detaches with the agent still running, reattach redraws                                                                                                                                                                                                                                                                                                                |
| Host terminfo into the VM                                  | `infocmp -x "$TERM" \| smolvm machine exec -i … tic -x -` works (xterm-ghostty, 256 colours)                                                                                                                                                                                                                                                                                                                                            |
| SSH (`smolvm machine ssh-config`)                          | works through smolvm's vsock proxy, 43–82 ms per command, agent forwarding off; sessions start in `/` (not `$HOME`)                                                                                                                                                                                                                                                                                                                     |
| mutagen 0.18.1 two-way-safe sync over that SSH             | initial sync 362 ms; Mac→VM edit 57 ms; VM→Mac edit 19 ms; 500 files written in the VM all on the Mac right after the write loop; **a `.git` created in the VM (nested or at the root) never reached the Mac** (`--ignore-vcs`). Needed: an ssh/scp wrapper with `-F <smolvm config>` and a fix for the `/` working directory (mutagen runs its agent by a relative path)                                                               |
| Memory returned to macOS                                   | after a 2.5 GB allocation in the guest, the VM's physical footprint went from a 2,881 MB peak back to ~505 MB                                                                                                                                                                                                                                                                                                                           |
| 5 VMs started in parallel                                  | all ready in 733 ms (~690 ms each); ~104 MB host footprint per idle VM                                                                                                                                                                                                                                                                                                                                                                  |
| `kill -9` of the VM's host process                         | VM shows `stopped`, no leftover processes, restarts in 360 ms with its disk intact; running sessions are lost                                                                                                                                                                                                                                                                                                                           |

**Limit found: the allowlist filters by DNS and IP, not by the site requested.** With
`registry.npmjs.org` allowed (a Cloudflare IP), `curl --resolve www.cloudflare.com:443:<npm IP>
https://www.cloudflare.com` from inside the VM returned **200**, while a plain request to
`www.cloudflare.com` was blocked at DNS. So an agent that connects by IP can reach any site served
from the same CDN addresses as an allowed host, which is a data-exfiltration path. agent-box's own
egress proxy (M5) must check the requested name (TLS SNI and HTTP `Host`) against the allowlist,
or route allowed traffic through it with the VM's direct egress limited to the proxy.

Still not tested: sleep/wake of the Mac, a real API key or OAuth token through the interceptor,
which extra hosts the `/login` flow needs, and whether `--allow-host-pattern` behaves differently
from `--allow-host` for the CDN case above.

### Candidates to evaluate

| Backend                       | Boundary                          | Mounts at same path | Docker inside                 | Notes                                                                                              |
| ----------------------------- | --------------------------------- | ------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| Lima (`limactl`, Apple VZ)    | full VM                           | virtiofs            | yes, with the docker template | open source, mature; slower boot (seconds to tens of seconds), so keep VMs per repo and reuse them |
| smolvm (libkrun)              | microVM                           | yes                 | reported working on HN        | open source, fast boot, small team; credential binding still maturing                              |
| Apple `container` (macOS 26+) | lightweight VM per container      | yes                 | needs testing                 | first-party, open source; may not allow a nested privileged daemon                                 |
| Docker Sandboxes (`sbx`)      | microVM, own Docker engine inside | yes                 | yes, built in                 | closed source, needs a Docker login, but has the most mature DinD and secret handling              |

### Steps

1. Spike each candidate on this Mac for: boot time (cold/warm), same-path mount and uid behaviour,
   `rg` over a large repo, running testcontainers inside, TTY behaviour through the M1 e2e suite
   (the handoff target becomes `limactl shell`, `smolvm exec`, … instead of `docker exec`), and
   what an escape from a privileged container inside the VM can reach.
2. Pick one open-source backend (Lima is the safe default if nothing else wins) and implement
   `VmRuntime`: create/start/stop, mounts, exec, labels-equivalent state (a small JSON file per box
   under `~/.agent-box/boxes/`).
3. Optionally an `SbxRuntime` for people who already use Docker Sandboxes.
4. `agent-box new <name> --backend vm` and per-repo `backend` in config; boxes needing Docker
   default to the VM backend once it's stable.

Effort: ~1–2 weeks after the spike.

## 5. Recommendation and order

1. Ship M1–M5 without Docker support; agents that need Docker get a clear message pointing to
   `--docker`.
2. **Stage A** next: it unblocks testcontainers and compose quickly, at the same isolation level
   boxes already have.
3. **Stage B** for untrusted work and as the long-term default for `--docker`, once a VM backend
   passes the TTY suite and boots fast enough.

Never offered as an option: mounting the host's Docker socket, privileged containers on the shared
OrbStack VM, or OrbStack machines as a security boundary.
