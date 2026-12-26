import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
  GiB,
  type GuestChannel,
  type HostServiceRuntime,
  type Machine,
  type MachineId,
} from "virtax";
import { PulseGuestAgent } from "../src/guest/agent.js";
import { createHostHttpServer, normalizeIp } from "../src/host/server.js";

function makeMachine(idVal: string, name: string, ip: string): Machine {
  return {
    id: idVal as MachineId,
    name,
    kind: "oci",
    phase: "running",
    wanted: "running",
    cpus: 2,
    memory: GiB(2),
    on: "worker-0",
    labels: { tenant: "acme", env: "test" },
    tags: ["pulse"],
    needs: { architecture: "x86-64" },
    shape: {
      kind: "oci",
      cpus: 2,
      memory: GiB(2),
      devices: [
        {
          kind: "net",
          name: "main",
          network: "net_1",
          ip,
        },
      ],
    },
    devices: [
      {
        kind: "net",
        name: "main",
        network: "net_1",
        ip,
        mac: "02:00:00:00:00:01",
        egress: true,
        names: [],
      },
    ],
    command: ["/bin/app"],
    args: [],
    env: {},
    services: [{ service: "pulse" }],
  };
}

describe("Host IMDSv2 server", () => {
  let nowMs = 1_700_000_000_000;
  const vmA = makeMachine("mch_a", "vm-a", "10.64.0.10");
  const vmB = makeMachine("mch_b", "vm-b", "10.64.0.11");
  const agentA = new PulseGuestAgent({ initialMachineId: vmA.id, now: () => nowMs });
  const agentB = new PulseGuestAgent({ initialMachineId: vmB.id, now: () => nowMs });

  const ipMap = new Map<string, Machine>([
    ["10.64.0.10", vmA],
    ["10.64.0.11", vmB],
  ]);
  const agentMap = new Map<string, PulseGuestAgent>([
    [vmA.id, agentA],
    [vmB.id, agentB],
  ]);

  const runtime: HostServiceRuntime = {
    listen: "127.0.0.1:0",
    config: { tokenSecret: "test-secret" },
    async whoIs(ip) {
      return ipMap.get(ip);
    },
    service(machineRef, serviceName): GuestChannel {
      const mid = typeof machineRef === "string" ? machineRef : machineRef.id;
      const agent = agentMap.get(mid);
      if (!agent || serviceName !== "pulse") {
        throw new Error("unavailable");
      }
      const methods = agent.methods();
      const ch: GuestChannel = {
        machine: mid as MachineId,
        service: serviceName,
        async unary(method, req) {
          return methods[method](req);
        },
        async stream() {
          throw new Error("not implemented");
        },
        as: (make) => make(ch),
      };
      return ch;
    },
    close() {
      // Nothing to close.
    },
  };

  const host = createHostHttpServer(runtime, {
    allowTestCallerIpHeader: true,
    now: () => nowMs,
  });
  let baseUrl = "";

  before(async () => {
    await agentA.init({ machine: vmA.id, why: "started", config: {} });
    await agentB.init({ machine: vmB.id, why: "started", config: {} });
    await new Promise<void>((resolve) => host.server.listen(0, "127.0.0.1", resolve));
    const port = (host.server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => host.server.close(() => resolve()));
  });

  it("strips IPv6-mapped IPv4 prefix", () => {
    assert.equal(normalizeIp("::ffff:10.64.0.10"), "10.64.0.10");
    assert.equal(normalizeIp("10.64.0.10"), "10.64.0.10");
  });

  it("enforces IMDSv2 TTL, unknown caller rejection, IP+machine binding, and expiration", async () => {
    const unknownRes = await fetch(`${baseUrl}/latest/api/token`, {
      method: "PUT",
      headers: {
        "x-aws-ec2-metadata-token-ttl-seconds": "60",
        "x-virtax-test-caller-ip": "10.64.0.99",
      },
    });
    assert.equal(unknownRes.status, 403);

    const badTtlRes = await fetch(`${baseUrl}/latest/api/token`, {
      method: "PUT",
      headers: {
        "x-aws-ec2-metadata-token-ttl-seconds": "99999",
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(badTtlRes.status, 400);

    const noTokenRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: { "x-virtax-test-caller-ip": "10.64.0.10" },
    });
    assert.equal(noTokenRes.status, 401);

    const tokenRes = await fetch(`${baseUrl}/latest/api/token`, {
      method: "PUT",
      headers: {
        "x-aws-ec2-metadata-token-ttl-seconds": "30",
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(tokenRes.status, 200);
    const token = await tokenRes.text();

    const idRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(idRes.status, 200);
    assert.equal(await idRes.text(), "mch_a");

    // Cross-VM replay must fail.
    const replayRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.11",
      },
    });
    assert.equal(replayRes.status, 401);

    // Same IP reassigned to a different machine ID must also fail.
    ipMap.set("10.64.0.10", vmB);
    const reusedIpRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(reusedIpRes.status, 401);
    ipMap.set("10.64.0.10", vmA);

    // Guest proxy works while token is valid.
    const snapRes = await fetch(`${baseUrl}/latest/meta-data/guest/snapshot`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as { machineId: string };
    assert.equal(snap.machineId, "mch_a");

    // Guest VM callers must be blocked from scraping host-wide /metrics (multi-tenant isolation).
    const vmMetricsRes = await fetch(`${baseUrl}/metrics`, {
      headers: { "x-virtax-test-caller-ip": "10.64.0.10" },
    });
    assert.equal(vmMetricsRes.status, 403);

    // Identity document and signature fetched at different timestamps still verify together.
    const docRes = await fetch(`${baseUrl}/latest/meta-data/identity/document`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(docRes.status, 200);
    const doc = (await docRes.json()) as Parameters<typeof host.authority.verifyIdentityDocument>[0];

    nowMs += 5_000;
    const sigRes = await fetch(`${baseUrl}/latest/meta-data/identity/signature`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(sigRes.status, 200);
    const sig = await sigRes.text();
    assert.equal(host.authority.verifyIdentityDocument(doc, sig), true);

    // Host-local Prometheus scrape succeeds with IMDS counters and guest gauges.
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /virtax_pulse_imds_tokens_issued_total 1/);
    assert.match(metricsText, /virtax_guest_memory_used_bytes\{machine_id="mch_a"/);

    // Stale tracked VM whose IP is no longer mapped gets pruned cleanly on scrape.
    ipMap.delete("10.64.0.10");
    const prunedMetricsRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(prunedMetricsRes.status, 200);
    const prunedText = await prunedMetricsRes.text();
    assert.doesNotMatch(prunedText, /virtax_guest_memory_used_bytes\{machine_id="mch_a"/);
    ipMap.set("10.64.0.10", vmA);

    // Advance past remaining TTL: token must expire.
    nowMs += 26_000;
    const expiredRes = await fetch(`${baseUrl}/latest/meta-data/instance-id`, {
      headers: {
        "x-aws-ec2-metadata-token": token,
        "x-virtax-test-caller-ip": "10.64.0.10",
      },
    });
    assert.equal(expiredRes.status, 401);
  });
});
