# virtax-pulse

Production-grade **Host Service**, **Guest Service**, **Prometheus Exporter**, **Control-Plane Metering Ledger**, and **Hook-Verified Fork Orchestrator** built for [Virtax](https://github.com/boxd-sh/virtax).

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

See [deploy/gcp-setup.md](deploy/gcp-setup.md) for single-node deployment on a GCP nested-virtualization VM (`ubuntu-2604-lts-amd64`, Kernel 7.0) using [deploy/cluster.single-node.toml](deploy/cluster.single-node.toml), [deploy/Dockerfile.host](deploy/Dockerfile.host), [deploy/Dockerfile.guest](deploy/Dockerfile.guest), and [deploy/grafana-dashboard.json](deploy/grafana-dashboard.json).

## Benchmarks

Benchmarks executed against the local in-memory `virtax/testing` control plane are unit/harness sanity checks only. Live KVM hardware latency numbers (`captureMs`, `p50ReadyMs`, `p99ReadyMs`, `hibernateMs`, `wakeMs`) will be recorded and appended here after running on a single-node Linux KVM cluster.

## Hackathon Disclosure

Built by Yefan Tao (`kittenlabs.xrm@gmail.com`) during the boxd virtax Holiday Hackathon (2026-12-21 to 2027-01-02). All source code in this repository is original work written during the hackathon and released under Apache-2.0.
