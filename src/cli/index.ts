#!/usr/bin/env node
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  connect,
  GiB,
  id,
  type Client,
  type GuestChannel,
  type HostServiceRuntime,
  type Machine,
  type MachineId,
  type NetState,
} from "virtax";
import { control } from "virtax/testing";
import { MeteringLedger } from "../control/meter.js";
import { ForkOrchestrator } from "../control/orchestrator.js";
import { PulseGuestAgent } from "../guest/agent.js";
import { createHostHttpServer } from "../host/server.js";
import {
  decodeJson,
  encodeJson,
  METHOD_HOOK_HISTORY,
  METHOD_SNAPSHOT,
  METHOD_TAIL_LOGS,
  PULSE_SERVICE_NAME,
  type GuestSnapshot,
  type HookHistoryResponse,
  type TailLogsResponse,
} from "../protocol/types.js";

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function makeInProcessChannel(
  machineId: MachineId,
  service: string,
  agent: PulseGuestAgent,
): GuestChannel {
  const handlers = agent.methods();
  const channel: GuestChannel = {
    machine: machineId,
    service,
    async unary(method, request) {
      const fn = handlers[method];
      if (!fn) {
        throw new Error(`unknown guest method: ${method}`);
      }
      return fn(request);
    },
    async stream() {
      throw new Error("streaming not used in demo-local");
    },
    as: (make) => make(channel),
  };
  return channel;
}

function getMachineIp(machine: Machine): string {
  const net = machine.devices.find((d): d is NetState => d.kind === "net");
  return net?.ip ?? "10.64.0.1";
}

function printHelp(): void {
  console.log(`virtax-pulse CLI

Usage:
  virtax-pulse status
  virtax-pulse inspect <machine-id>
  virtax-pulse fork <machine-id> --count <n> --network <net-id> [--prefix <name>]
  virtax-pulse hibernate-bench <machine-id>
  virtax-pulse meter [--port <port>]
  virtax-pulse demo-local

Environment (for live cluster commands):
  VIRTAX_API      https://api.example.com or control node hostname
  VIRTAX_API_KEY  API key created by vx key create
`);
}

async function cmdStatus(client: Client): Promise<void> {
  const [version, nodes, machines, disks, points, networks] = await Promise.all([
    client.cluster.version(),
    client.node.list(),
    client.machine.list(),
    client.disk.list(),
    client.point.list(),
    client.network.list(),
  ]);
  console.log(`Virtax build: ${version.build}`);
  console.log(
    `Nodes: ${nodes.length} | Machines: ${machines.length} | Disks: ${disks.length} | Points: ${points.length} | Networks: ${networks.length}`,
  );
  for (const m of machines) {
    console.log(
      `  ${m.id}  ${(m.name ?? "-").padEnd(18)}  ${m.phase.padEnd(10)}  ${m.cpus} vCPU  ${(m.memory / GiB(1)).toFixed(2)} GiB  on=${m.on}`,
    );
  }
}

async function cmdInspect(client: Client, machineRef: string): Promise<void> {
  const machine = await client.machine.get(id.machine(machineRef));
  let guest: {
    snapshot: GuestSnapshot | null;
    hooks: HookHistoryResponse | null;
    logs: TailLogsResponse | null;
    error: string | null;
  } | null = null;
  if (
    machine.kind === "oci" &&
    machine.services.some((s) => s.service === PULSE_SERVICE_NAME)
  ) {
    try {
      const ch = client.machine.service(machine.id, PULSE_SERVICE_NAME);
      const [snapBytes, hooksBytes, logsBytes] = await Promise.all([
        ch.unary(METHOD_SNAPSHOT, encodeJson({})),
        ch.unary(METHOD_HOOK_HISTORY, encodeJson({})),
        ch.unary(METHOD_TAIL_LOGS, encodeJson({ maxLines: 50 })),
      ]);
      guest = {
        snapshot: decodeJson<GuestSnapshot>(snapBytes),
        hooks: decodeJson<HookHistoryResponse>(hooksBytes),
        logs: decodeJson<TailLogsResponse>(logsBytes),
        error: null,
      };
    } catch (error) {
      guest = {
        snapshot: null,
        hooks: null,
        logs: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  console.log(JSON.stringify({ machine, guest }, null, 2));
}

async function cmdFork(
  client: Client,
  machineRef: string,
  args: readonly string[],
): Promise<void> {
  const count = Number(parseFlag(args, "--count") ?? "3");
  const networkRef = parseFlag(args, "--network");
  if (!networkRef) {
    throw new Error("missing required flag --network <net-id>");
  }
  const namePrefix = parseFlag(args, "--prefix");
  const source = await client.machine.get(id.machine(machineRef));
  const orchestrator = new ForkOrchestrator();
  const report = await orchestrator.fanoutFork(client, source, {
    count,
    network: id.network(networkRef),
    ...(namePrefix ? { namePrefix } : {}),
  });
  console.log(
    `Forked ${report.branches.length} branches from ${source.id} via point ${report.point.id}`,
  );
  console.log(
    `captureMs=${report.captureMs} p50ReadyMs=${report.p50ReadyMs} p99ReadyMs=${report.p99ReadyMs} totalMs=${report.totalMs} distinctNonces=${report.allNoncesDistinct} nonceVerification=${report.nonceVerification}`,
  );
  for (const b of report.branches) {
    const errSuffix = b.hookError ? ` hookError=${JSON.stringify(b.hookError)}` : "";
    console.log(
      `  ${b.machine.id} (${b.machine.name ?? "-"}) readyMs=${b.readyMs} gen=${b.forkGeneration ?? "n/a"} nonce=${b.bootNonce ? b.bootNonce.slice(0, 8) : "n/a"}${errSuffix}`,
    );
  }
  if (report.nonceVerification === "failed") {
    console.error(
      "ERROR: guest bootNonce uniqueness verification failed across forked branches",
    );
    process.exitCode = 1;
  }
}

async function cmdHibernateBench(
  client: Client,
  machineRef: string,
): Promise<void> {
  const machine = await client.machine.get(id.machine(machineRef));
  const orchestrator = new ForkOrchestrator();
  const result = await orchestrator.hibernateCycle(client, machine);
  console.log(JSON.stringify(result, null, 2));
}

async function cmdMeter(client: Client, args: readonly string[]): Promise<void> {
  const port = Number(parseFlag(args, "--port") ?? "9108");
  const ledger = new MeteringLedger();
  await ledger.bootstrap(client);

  let watchHealthy = true;
  let lastWatchError: string | null = null;
  const ac = new AbortController();
  const watcher = ledger.watch(client, ac.signal).catch((error) => {
    if (ac.signal.aborted) {
      return;
    }
    watchHealthy = false;
    lastWatchError = error instanceof Error ? error.message : String(error);
    console.error(`ERROR: metering watch stream failed: ${lastWatchError}`);
  });

  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(watchHealthy ? 200 : 503, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          {
            status: watchHealthy ? "ok" : "degraded",
            watchHealthy,
            cursor: ledger.cursor,
            lastWatchError,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (req.url === "/metrics") {
      const watchMetric = [
        "# HELP virtax_pulse_meter_watch_healthy Whether the control-plane event watch stream is healthy (1=healthy, 0=failed).",
        "# TYPE virtax_pulse_meter_watch_healthy gauge",
        `virtax_pulse_meter_watch_healthy ${watchHealthy ? 1 : 0}`,
      ].join("\n");
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(`${ledger.toPrometheus()}${watchMetric}\n`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        { watchHealthy, lastWatchError, ...ledger.snapshot() },
        null,
        2,
      ),
    );
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`virtax-pulse metering exporter listening on http://127.0.0.1:${port}/metrics`);
  console.log(ledger.formatTable());

  await new Promise<void>((resolve) => {
    const stop = () => {
      ac.abort();
      server.close(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await watcher;
}

function unwrapDemoArrival(
  arrival: { readonly arrived: Machine } | { readonly calledOff: Machine; readonly doing: string; readonly why: string } | { readonly overtaken: Machine },
): Machine {
  if ("arrived" in arrival) {
    return arrival.arrived;
  }
  if ("calledOff" in arrival) {
    throw new Error(`demo operation called off (${arrival.doing}): ${arrival.why}`);
  }
  return arrival.overtaken;
}

async function cmdDemoLocal(): Promise<void> {
  console.log("=== virtax-pulse local E2E demo ===");
  console.log("Mode: in-memory virtax/testing control plane + real IMDSv2 HTTP + real PulseGuestAgent");

  const ctl = await control();
  const client = await connect({
    endpoint: "https://demo.virtax.local",
    apiKey: "vx_demo_key",
  });
  const ledger = new MeteringLedger();
  const agents = new Map<string, PulseGuestAgent>();
  const machinesByIp = new Map<string, Machine>();
  const machinesById = new Map<string, Machine>();

  const runtime: HostServiceRuntime = {
    listen: "127.0.0.1:0",
    config: { tokenSecret: "demo-hmac-secret-for-local-e2e" },
    async whoIs(address: string): Promise<Machine | undefined> {
      return machinesByIp.get(address);
    },
    service(machineRef, serviceName): GuestChannel {
      const mid = typeof machineRef === "string" ? machineRef : machineRef.id;
      const agent = agents.get(mid);
      if (!agent || serviceName !== PULSE_SERVICE_NAME) {
        throw new Error(`guest service ${serviceName} unavailable on ${mid}`);
      }
      return makeInProcessChannel(mid as MachineId, serviceName, agent);
    },
    close() {
      // No external sockets to close in local demo.
    },
  };

  const host = createHostHttpServer(runtime, {
    allowTestCallerIpHeader: true,
    getMeterSamples: () => ledger.toMeterSamples(),
    trackedMachines: () => [...machinesById.values()],
  });

  await new Promise<void>((resolve) => host.server.listen(0, "127.0.0.1", resolve));
  const port = (host.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Provision network, boot disk, and primary VM over real gRPC wire protocol.
    const net = await client.network.create({ name: "pulse-demo-net" });
    const disk = await client.disk.fromImage(
      "docker.io/library/busybox:1.37",
      { name: "pulse-demo-boot" },
      { wait: true },
    );
    const created = await client.machine.create(
      {
        name: "sandbox-root",
        cpus: 2,
        memory: GiB(2),
        labels: { tenant: "acme", role: "agent-template" },
        tags: ["pulse", "demo"],
        from: await client.image.oci(disk),
        devices: [client.machine.device.net({ name: "main", network: net })],
      },
      { wait: true },
    );
    const rootMachine = unwrapDemoArrival(created);
    const rootIp = getMachineIp(rootMachine);

    const rootAgent = new PulseGuestAgent();
    rootAgent.setEphemeralCache("warm-session", "pre-fork-secret");
    await rootAgent.init({
      machine: rootMachine.id,
      why: "started",
      config: { tags: { role: "agent-template" } },
    });

    agents.set(rootMachine.id, rootAgent);
    machinesByIp.set(rootIp, rootMachine);
    machinesById.set(rootMachine.id, rootMachine);
    ledger.recordMachine(rootMachine);
    ledger.recordDisk(disk);

    // 2. Fetch IMDSv2 token and instance identity from the VM IP.
    const tokenRes = await fetch(`${baseUrl}/latest/api/token`, {
      method: "PUT",
      headers: {
        "x-aws-ec2-metadata-token-ttl-seconds": "300",
        "x-virtax-test-caller-ip": rootIp,
      },
    });
    const token = await tokenRes.text();
    const docRes = await fetch(`${baseUrl}/latest/meta-data/identity/document`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": rootIp,
      },
    });
    const identityDoc = await docRes.json();
    console.log("\n[1] IMDSv2 Verified Identity Document:");
    console.log(JSON.stringify(identityDoc, null, 2));

    // Verify cross-IP replay protection fails with 401.
    const replayRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.99",
      },
    });
    console.log(`[2] Cross-IP IMDSv2 replay check: HTTP ${replayRes.status} (expected 403 for unknown IP)`);

    // 3. Fire before-capture hook and capture a real Point.
    await rootAgent.hook({ moment: "before-capture" });
    const point = await client.machine.capture(
      rootMachine,
      { name: "sandbox-root-warm-pt" },
      { wait: true },
    );
    ledger.applyEvent({
      at: 1,
      time: new Date(),
      what: "point-captured",
      point: point.id,
      of: rootMachine.id,
    });

    // 4. Fork 3 isolated branches in parallel from the Point.
    const forkStart = performance.now();
    const branches = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const bootCopy = await client.disk.copy(
          point.disks["boot"]!,
          { name: `branch-${n}-boot` },
          { wait: true },
        );
        if (point.kind !== "oci") {
          throw new Error("expected an oci point in demo-local");
        }
        const arrival = await client.machine.create(
          {
            name: `sandbox-branch-${n}`,
            labels: { tenant: "acme", branch: String(n) },
            from: await client.image.point(point, { disk: bootCopy }),
            devices: [client.machine.device.net({ name: "main", network: net })],
          },
          { wait: true },
        );
        const branchMachine = unwrapDemoArrival(arrival);
        const branchAgent = rootAgent.cloneForFork(branchMachine.id);
        await branchAgent.hook({ moment: "after-start-from-point" });

        const branchIp = getMachineIp(branchMachine);
        agents.set(branchMachine.id, branchAgent);
        machinesByIp.set(branchIp, branchMachine);
        machinesById.set(branchMachine.id, branchMachine);
        ledger.recordMachine(branchMachine);
        ledger.recordFork(rootMachine.id);

        return { branchMachine, branchAgent, branchIp };
      }),
    );
    const forkMs = Number((performance.now() - forkStart).toFixed(2));
    console.log(`\n[3] Forked 3 branches from ${point.id} in ${forkMs} ms:`);
    console.log(
      `  root    ${rootMachine.id} ip=${rootIp} gen=${rootAgent.currentForkGeneration} nonce=${rootAgent.currentBootNonce.slice(0, 8)} cache=${rootAgent.ephemeralCacheSize}`,
    );
    for (const b of branches) {
      console.log(
        `  branch  ${b.branchMachine.id} ip=${b.branchIp} gen=${b.branchAgent.currentForkGeneration} nonce=${b.branchAgent.currentBootNonce.slice(0, 8)} cache=${b.branchAgent.ephemeralCacheSize}`,
      );
    }

    // 5. Run hibernate + wake cycle on root machine.
    const hibStart = performance.now();
    await client.machine.hibernate(rootMachine, { wait: true });
    const hibMs = Number((performance.now() - hibStart).toFixed(2));
    ledger.applyEvent({
      at: 2,
      time: new Date(),
      what: "machine-phase",
      machine: rootMachine.id,
      from: "running",
      to: "hibernated",
    });

    await new Promise((r) => setTimeout(r, 80));

    const wakeStart = performance.now();
    await client.machine.wake(rootMachine, { wait: true });
    const wakeMs = Number((performance.now() - wakeStart).toFixed(2));
    await rootAgent.hook({ moment: "after-wake" });
    ledger.applyEvent({
      at: 3,
      time: new Date(),
      what: "machine-phase",
      machine: rootMachine.id,
      from: "hibernated",
      to: "running",
    });
    console.log(`\n[4] Hibernate/wake cycle on ${rootMachine.id}: hibernate=${hibMs}ms wake=${wakeMs}ms`);

    // 6. Print metering table.
    console.log("\n[5] Metering Ledger:");
    console.log(ledger.formatTable());

    // 7. Scrape Prometheus /metrics endpoint.
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metricsBody = await metricsRes.text();
    const preview = metricsBody.split("\n").slice(0, 28).join("\n");
    console.log("\n[6] Prometheus /metrics excerpt:");
    console.log(preview);
    console.log(`... (${metricsBody.split("\n").length} total lines)`);
  } finally {
    await new Promise<void>((resolve) => host.server.close(() => resolve()));
    await client.close();
    await ctl.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "demo-local") {
    await cmdDemoLocal();
    return;
  }

  const client = await connect();
  try {
    switch (cmd) {
      case "status":
        await cmdStatus(client);
        break;
      case "inspect": {
        const machineRef = args[1];
        if (!machineRef) {
          throw new Error("usage: virtax-pulse inspect <machine-id>");
        }
        await cmdInspect(client, machineRef);
        break;
      }
      case "fork": {
        const machineRef = args[1];
        if (!machineRef) {
          throw new Error("usage: virtax-pulse fork <machine-id> --count <n> --network <net-id>");
        }
        await cmdFork(client, machineRef, args.slice(2));
        break;
      }
      case "hibernate-bench": {
        const machineRef = args[1];
        if (!machineRef) {
          throw new Error("usage: virtax-pulse hibernate-bench <machine-id>");
        }
        await cmdHibernateBench(client, machineRef);
        break;
      }
      case "meter":
        await cmdMeter(client, args.slice(1));
        break;
      default:
        throw new Error(`unknown command: ${cmd}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
