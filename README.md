# virtax-pulse

Production-focused **Host Service**, **Guest Service**, **Prometheus Exporter**, **Control-Plane Metering Ledger**, and **Hook-Verified Fork Orchestrator** built for [Virtax](https://github.com/boxd-sh/virtax).

**Live KVM Demo Video (1080p, 50s):** [virtax-pulse-demo.mp4](https://github.com/kittenlabsxrm-web/virtax-pulse/releases/download/v0.1.0/virtax-pulse-demo.mp4) ([Release v0.1.0](https://github.com/kittenlabsxrm-web/virtax-pulse/releases/tag/v0.1.0))

Virtax ships the underlying extension contracts (`[[cluster.host_services]]`, `[[cluster.guest_services]]`, `Hosted.WhoIs`, `Hosted.Call`, and lifecycle hooks), with minimal example stubs (`try-who` and `try-echo`). **virtax-pulse** turns those primitives into a complete operational suite:

1. **Host Service (`pulse-imds` @ `169.254.169.254`)**:
   - AWS-style **IMDSv2** session token endpoint (`PUT /latest/api/token`) with strict TTL bounds (1 to 21,600 seconds) and HMAC-SHA256 signatures.
   - Tokens are strictly bound to **both** caller IP and `machine.id`, blocking cross-VM replay across IP reuse or memory forks.
   - Signed **instance identity documents** (`/latest/meta-data/identity/document` and `/identity/signature`).
   - Authenticated **guest RPC proxy** (`/guest/snapshot`, `/guest/hooks`, `/guest/logs`).
   - **Prometheus/OpenMetrics `/metrics` exporter** aggregating IMDS counters, guest `/proc` telemetry, hook counters, and optional metering totals.
2. **Guest Service (`pulse`)**:
   - Runs inside `oci` microVMs, started by `virtax-init`.
   - Implements all three Virtax lifecycle hooks:
     - `before-capture`: runs `sync` (on Linux), executes an optional `quiesceCommand` with timeout, and writes a JSON checkpoint marker file.
     - `after-start-from-point`: increments `forkGeneration`, rotates the VM `bootNonce` (UUID), clears ephemeral caches, and writes a post-fork marker so clones never share stale runtime identity.
     - `after-wake`: calculates hibernated duration since capture and appends an audit record.
   - Reads real Linux `/proc/meminfo`, `/proc/loadavg`, `/proc/uptime`, and `/proc/self/fd` (with automatic `node:os` fallback for non-Linux unit tests).
   - Serves typed JSON RPC methods over `serveGuestService`: `/pulse.v1.Agent/Snapshot`, `/pulse.v1.Agent/HookHistory`, `/pulse.v1.Agent/Quiesce`, `/pulse.v1.Agent/TailLogs`.
3. **Control-Plane Metering Ledger & Fork Orchestrator**:
   - `MeteringLedger`: bootstraps from `client.machine.list()`, `client.disk.list()`, `client.point.list()`, consumes live `client.events.watch()` events, and computes exact per-machine and per-tenant `vCPU-s`, `GiB-s`, phase durations, `hibernateSavingsRatio`, captures, and forks.
   - `ForkOrchestrator`: performs hook-verified `capture`, parallel copy-on-write fan-out `fork` with `p50`/`p99` readiness latencies and distinct-nonce checks, and `hibernateCycle` benchmarking.

## Architecture

```mermaid
flowchart LR
  subgraph Control["Control Plane & Operator"]
    API["Virtax Control API (gRPC)"]
    CLI["virtax-pulse CLI / MeteringLedger / ForkOrchestrator"]
  end
  subgraph Worker["Virtax Worker Host"]
    HOST["pulse-imds Host Service (169.254.169.254)"]
    PROM["Prometheus / Grafana (/metrics)"]
    subgraph VM1["oci microVM (Root)"]
      G1["pulse Guest Agent (bootNonce A, gen 0)"]
    end
    subgraph VM2["oci microVM (Forked from Point)"]
      G2["pulse Guest Agent (bootNonce B, gen 1)"]
    end
  end
  VM1 -- "PUT /latest/api/token\nGET /latest/meta-data/*" --> HOST
  VM2 -- "IMDSv2 (IP+MachineID bound)" --> HOST
  HOST -- "Hosted.WhoIs / Hosted.Call" --> G1
  HOST -- "Hosted.WhoIs / Hosted.Call" --> G2
  PROM -- "GET /metrics" --> HOST
  CLI -- "gRPC watch / capture / fork / hibernate" --> API
```

## Quickstart (Local, Zero Cluster Required)

Requires Node.js 22 or newer.

```bash
npm install
npm run build
npm run bundle
npm test
npm run demo
```

`npm run demo` starts an in-memory `virtax/testing` gRPC control plane, a real `createHostHttpServer` IMDSv2 + Prometheus HTTP server, and real `PulseGuestAgent` instances. It verifies:
- IMDSv2 token issuance and signed identity document retrieval
- Rejection of cross-IP token replay
- `before-capture` hook execution and Point creation
- Parallel 3-branch CoW fork with rotated `bootNonce` and incremented `forkGeneration` per branch
- Hibernate and wake cycle with `after-wake` hook auditing
- Metering ledger table and Prometheus `/metrics` exposition output

## CLI Reference

```bash
virtax-pulse status
virtax-pulse inspect <machine-id>
virtax-pulse fork <machine-id> --count 5 --network <net-id>
virtax-pulse hibernate-bench <machine-id>
virtax-pulse meter --port 9108
virtax-pulse demo-local
```

Live cluster commands read `VIRTAX_API` and `VIRTAX_API_KEY`, matching `vx`.

## HTTP Endpoints (Host Service)

| Method & Path | Auth | Description |
| :--- | :--- | :--- |
| `PUT /latest/api/token` | Caller IP via `WhoIs` | Issues HMAC-SHA256 IMDSv2 token bound to `machine.id` + IP (`X-aws-ec2-metadata-token-ttl-seconds`: 1 to 21600) |
| `GET /latest/meta-data/` | IMDSv2 token | Lists available metadata paths |
| `GET /latest/meta-data/instance-id` | IMDSv2 token | Returns `machine.id` |
| `GET /latest/meta-data/hostname` | IMDSv2 token | Returns machine name |
| `GET /latest/meta-data/local-ipv4` | IMDSv2 token | Returns primary net IPv4 |
| `GET /latest/meta-data/labels` | IMDSv2 token | Returns JSON labels map (`labels/<key>` for single value) |
| `GET /latest/meta-data/identity/document` | IMDSv2 token | Returns JSON instance identity document |
| `GET /latest/meta-data/identity/signature` | IMDSv2 token | Returns HMAC-SHA256 signature of the document |
| `GET /latest/meta-data/guest/snapshot` | IMDSv2 token | Proxies `/pulse.v1.Agent/Snapshot` from caller's guest agent |
| `GET /latest/meta-data/guest/hooks` | IMDSv2 token | Proxies `/pulse.v1.Agent/HookHistory` |
| `GET /latest/meta-data/guest/logs` | IMDSv2 token | Proxies `/pulse.v1.Agent/TailLogs` |
| `GET /metrics` | Cluster internal | Prometheus/OpenMetrics exposition text |
| `GET /pulse/healthz` | None | Health check JSON |

## Guest RPC Methods

| Method | Payload | Description |
| :--- | :--- | :--- |
| `/pulse.v1.Agent/Snapshot` | `{}` | Returns `GuestSnapshot` (`bootNonce`, `forkGeneration`, memory, loadavg, uptime, fds, lastHook) |
| `/pulse.v1.Agent/HookHistory` | `{}` | Returns chronological `HookAuditEntry[]` |
| `/pulse.v1.Agent/Quiesce` | `{ reason?, runCommand? }` | Runs sync + optional `quiesceCommand` + writes checkpoint marker |
| `/pulse.v1.Agent/TailLogs` | `{ maxLines? }` | Returns agent ring buffer + configured log file tails |

## Deploying to a Real Virtax Cluster

See [deploy/aws-setup.md](deploy/aws-setup.md) (verified on AWS Free Tier `m7i-flex.large`, Ubuntu 26.04.1 LTS, Kernel `7.0.0-1021-aws`) or [deploy/gcp-setup.md](deploy/gcp-setup.md) for single-node deployment using [deploy/cluster.single-node.toml](deploy/cluster.single-node.toml), [deploy/Dockerfile.host](deploy/Dockerfile.host), [deploy/Dockerfile.guest](deploy/Dockerfile.guest), and [deploy/grafana-dashboard.json](deploy/grafana-dashboard.json).

## Security and Failure Semantics

- **Host-only `/metrics` isolation**: Guest microVMs resolved via `Hosted.WhoIs` are denied `GET /metrics` with HTTP 403 so tenants cannot scrape other VMs' telemetry. Set `config.metricsToken` (or `PULSE_METRICS_TOKEN`) to additionally require Bearer authentication. Stale entries whose IP no longer resolves to the same `machine.id` are pruned on scrape.
- **Deterministic verifiable identity signatures**: Both `/latest/meta-data/identity/document` and `/latest/meta-data/identity/signature` derive `issuedAt` from the IMDSv2 token's `iat` claim, so documents and HMAC signatures fetched across separate HTTP calls always verify together via `verifyIdentityDocument()`.
- **Fail-closed `before-capture` quiesce**: By default, if `sync` or `quiesceCommand` exits non-zero, `hook("before-capture")` records the failure in hook history and throws instead of silently succeeding (opt out per VM with `failOpenOnQuiesce: true`).
- **Segmented metering with event deduplication**: `MeteringLedger` accumulates `vcpuMs` and `memoryByteMs` per phase interval so mid-life resizes never rewrite historical bills, ignores duplicate `event.at` sequences, and blocks out-of-order phase regressions.
- **Partial-failure fork cleanup and strict nonce checks**: If any parallel branch fails in `ForkOrchestrator.fanoutFork()`, created branch VMs and copied disks are cleaned up (best effort) and reported via `ForkPartialFailureError`. `overtaken` arrivals with unexpected phases fail loudly. When the `pulse` guest service is attached, missing or duplicate `bootNonce` values produce `nonceVerification: "failed"` and exit code `1` in the CLI.
- **Metering stream health**: `virtax-pulse meter` reports `watchHealthy`, returns HTTP `503` on `/healthz`, and exposes `virtax_pulse_meter_watch_healthy 0` if the control-plane event watch stream drops unexpectedly.

## Benchmarks (Live Nested KVM on AWS)

Measured end-to-end from Windows over gRPC against a real single-node Virtax cluster:
- **Host**: AWS Free Tier `m7i-flex.large` (`us-west-2`, 2 vCPU, 8 GiB RAM, `NestedVirtualization=enabled`, Intel APICv active)
- **OS / Kernel**: Ubuntu 26.04.1 LTS, Kernel `7.0.0-1021-aws` (`virtax_host.ko` ABI 2)
- **Virtax**: `0.1.21` (build `8c7846ee18fee6db`)
- **Workload**: Alpine 3.21 `oci` microVM (`1` vCPU, `512 MiB` RAM) with `pulse` guest service + `pulse-imds` host service (`169.254.169.254:80`)

| Operation | Measured Result | Notes |
| :--- | :--- | :--- |
| Point capture (`captureMs`) | `2259.15 ms` | Includes `before-capture` hook (`5 ms`, `synced: true`) |
| 3-branch CoW fork `p50ReadyMs` | `1069.97 ms` | Parallel `disk.copy` + `image.point` + `machine.create` (wait) |
| 3-branch CoW fork `p99ReadyMs` | `1094.18 ms` | Branch readiness range: `952.50 ms` to `1094.18 ms` |
| 3-branch CoW fork `totalMs` | `3473.67 ms` | Capture + 3 parallel clones running with `after-start-from-point` |
| Per-clone `bootNonce` uniqueness | `distinctNonces=true` | Root `8c392e40`, clones `e865ef56`, `6745048c`, `f2fcbc01` (`gen=1`) |
| Hibernate (`hibernateMs`) | `2028.95 ms` | Full memory + disk state saved to pool |
| Wake (`wakeMs`) | `480.73 ms` | Includes `after-wake` hook (`1 ms`, `hibernatedDurationMs: 2403`) |
| Cross-fork IMDSv2 replay check | `HTTP 401` | `unauthorized: caller IP mismatch` when clone replayed root token |
| Guest telemetry scrape (`/metrics`) | `source: "procfs"` | Live `openFds: 26`, memory, loadavg, `fork_generation`, `hooks_total` |

*(Note: measurements above are from nested virtualization on a single 2-vCPU cloud VM; bare-metal workers run significantly faster.)*

## Production Engineering Notes (Verified on Live KVM)

Deploying `virtax-pulse` on real Virtax `0.1.21` surfaced four subtle runtime behaviors that pure mock testing never catches:

1. **Snapshot-Fork Userspace PRNG Cloning**: In an initial live fork test, Node.js `crypto.randomUUID()` returned the exact same UUID (`58a2b6a7-2341-4247-bac7-87b5d534d21a`) across all three clones inside `after-start-from-point`, because OpenSSL buffers a userspace entropy cache in snapshotted RAM. Reading `/proc/sys/kernel/random/uuid` proved the Linux kernel CSPRNG was already properly reseeded across all three clones. `defaultKernelUuid()` in `src/guest/agent.ts` now reads `/proc/sys/kernel/random/uuid` directly on Linux (falling back to `randomUUID({ disableEntropyCache: true })`), achieving `distinctNonces=true` on every clone.
2. **Post-Fork Authoritative Identity**: `virtax-init` invokes `after-start-from-point` on cloned microVMs without re-calling `init({ machine })`, so cached in-memory `machineId` values still reflect the parent VM. `pulse-imds` resolves identity dynamically via `Hosted.WhoIs` on every request and binds IMDSv2 tokens to both `callerIp` and `machine.id`, preventing cross-fork identity confusion or replay.
3. **Cross-Distro Guest Service Portability (`musl` / `glibc` / `distroless`)**: `virtax-init` mounts guest service images at `/virtax/services/<name>` inside the guest rootfs without chrooting, so a dynamically linked glibc `node` binary fails inside Alpine (`musl`) guests. `deploy/run-guest.sh` executes the image's bundled loader directly (`usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2`, bypassing Debian's absolute `/lib64` symlink) with `--library-path`, allowing `pulse` to run identically on Alpine, Debian, Ubuntu, and distroless guests.
4. **Non-Chrooted Host Service Paths**: `virtax-worker` resolves `command[0]` inside `files/` and runs host services with `cwd=files/` on the host OS. Using `node:22-bookworm-slim` (glibc) and relative script arguments (`app/host.mjs`) works cleanly, and `169.254.169.254:80` binds natively for Virtax microVMs even on AWS EC2.

## Hackathon Disclosure

Built by Yefan Tao (`kittenlabs.xrm@gmail.com`) during the boxd virtax Holiday Hackathon (2026-12-21 to 2027-01-02). All source code in this repository is original work written during the hackathon and released under Apache-2.0.
