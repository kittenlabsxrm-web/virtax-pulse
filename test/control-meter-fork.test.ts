import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connect, GiB, type Client, type Machine, type OciMachine } from "virtax";
import { control } from "virtax/testing";
import { MeteringLedger } from "../src/control/meter.js";
import {
  ForkOrchestrator,
  ForkPartialFailureError,
  unwrapArrival,
} from "../src/control/orchestrator.js";
import { encodeJson } from "../src/protocol/types.js";

describe("MeteringLedger", () => {
  it("computes exact vCPU-seconds, GiB-seconds, hibernate savings ratio, and tenant rollup", () => {
    const t0 = 1_700_000_000_000;
    const ledger = new MeteringLedger({ now: () => t0 });

    const machine: Machine = {
      id: "mch_meter_1",
      name: "worker-a",
      kind: "oci",
      phase: "running",
      wanted: "running",
      cpus: 4,
      memory: GiB(8),
      on: "worker-0",
      labels: { tenant: "team-x" },
      tags: [],
      needs: { architecture: "x86-64" },
      shape: { kind: "oci", cpus: 4, memory: GiB(8), devices: [] },
      devices: [],
      command: ["sh"],
      args: [],
      env: {},
      services: [],
    };

    ledger.recordMachine(machine, t0);
    // Run for 10 seconds, then hibernate for 30 seconds, then wake.
    ledger.applyEvent({
      at: 1,
      time: new Date(t0 + 10_000),
      what: "machine-phase",
      machine: machine.id,
      from: "running",
      to: "hibernated",
    });
    ledger.applyEvent({
      at: 2,
      time: new Date(t0 + 15_000),
      what: "point-captured",
      point: "pnt_1",
      of: machine.id,
    });
    ledger.applyEvent({
      at: 3,
      time: new Date(t0 + 40_000),
      what: "machine-phase",
      machine: machine.id,
      from: "hibernated",
      to: "running",
    });
    ledger.recordFork(machine.id);

    const snap = ledger.snapshot(t0 + 40_000);
    assert.equal(snap.totalMachines, 1);
    const row = snap.machines[0];
    assert.equal(row.runningSeconds, 10);
    assert.equal(row.hibernatedSeconds, 30);
    assert.equal(row.vcpuSeconds, 40);
    assert.equal(row.memoryGibSeconds, 80);
    assert.equal(row.hibernateSavingsRatio, 0.75);
    assert.equal(row.captures, 1);
    assert.equal(row.forks, 1);
    assert.equal(snap.tenants[0].tenant, "team-x");

    const prom = ledger.toPrometheus(t0 + 40_000);
    assert.match(prom, /virtax_meter_vcpu_seconds_total\{machine_id="mch_meter_1",machine_name="worker-a"\} 40/);
    assert.match(prom, /virtax_meter_memory_gib_seconds_total\{machine_id="mch_meter_1",machine_name="worker-a"\} 80/);
  });

  it("segments vCPU/memory accrual across resizes, deduplicates event.at, and ignores stale out-of-order events", () => {
    const t0 = 1_700_000_000_000;
    const ledger = new MeteringLedger({ now: () => t0 });
    const base: Machine = {
      id: "mch_seg",
      name: "resizable",
      kind: "oci",
      phase: "running",
      wanted: "running",
      cpus: 2,
      memory: GiB(4),
      on: "worker-0",
      labels: { tenant: "acme" },
      tags: [],
      needs: { architecture: "x86-64" },
      shape: { kind: "oci", cpus: 2, memory: GiB(4), devices: [] },
      devices: [],
      command: ["sh"],
      args: [],
      env: {},
      services: [],
    };
    ledger.recordMachine(base, t0);
    // Resize at t0+10s from 2c/4G to 6c/12G, then run 10s more.
    ledger.recordMachine({ ...base, cpus: 6, memory: GiB(12) }, t0 + 10_000);

    // Capture event at seq=10, then duplicate seq=10 must be ignored.
    ledger.applyEvent({
      at: 10,
      time: new Date(t0 + 12_000),
      what: "point-captured",
      point: "pnt_dup",
      of: base.id,
    });
    ledger.applyEvent({
      at: 10,
      time: new Date(t0 + 12_000),
      what: "point-captured",
      point: "pnt_dup",
      of: base.id,
    });

    // Stale older timestamp (t0+5s) with higher seq=11 must not roll phase back.
    ledger.applyEvent({
      at: 11,
      time: new Date(t0 + 5_000),
      what: "machine-phase",
      machine: base.id,
      from: "running",
      to: "stopped",
    });

    const snap = ledger.snapshot(t0 + 20_000);
    const row = snap.machines[0];
    assert.equal(row.phase, "running");
    assert.equal(row.captures, 1);
    assert.equal(row.vcpuSeconds, 2 * 10 + 6 * 10);
    assert.equal(row.memoryGibSeconds, 4 * 10 + 12 * 10);
  });
});

describe("ForkOrchestrator with virtax/testing control()", () => {
  it("captures a point, fans out 2 branches, and completes a hibernate/wake cycle", async () => {
    const ctl = await control();
    const client = await connect({
      endpoint: "https://test.virtax.local",
      apiKey: "vx_test_key",
    });

    try {
      const net = await client.network.create({ name: "test-net" });
      const disk = await client.disk.fromImage(
        "docker.io/library/busybox:1.37",
        { name: "test-boot" },
        { wait: true },
      );
      const arrival = await client.machine.create(
        {
          name: "orch-root",
          cpus: 2,
          memory: GiB(1),
          from: await client.image.oci(disk),
          devices: [client.machine.device.net({ name: "main", network: net })],
        },
        { wait: true },
      );
      assert.ok("arrived" in arrival);

      const orchestrator = new ForkOrchestrator();
      const report = await orchestrator.fanoutFork(client, arrival.arrived, {
        count: 2,
        network: net,
        namePrefix: "orch-branch",
      });
      assert.equal(report.branches.length, 2);
      assert.equal(report.allNoncesDistinct, true);
      assert.ok(report.point.id.startsWith("pnt_"));

      const cycle = await orchestrator.hibernateCycle(client, arrival.arrived);
      assert.equal(cycle.machineId, arrival.arrived.id);
      assert.ok(cycle.hibernateMs >= 0);
      assert.ok(cycle.wakeMs >= 0);
    } finally {
      await client.close();
      await ctl.close();
    }
  });

  it("rejects overtaken arrivals with unexpected phases", () => {
    const runningMachine: Machine = {
      id: "mch_ov",
      name: "ov",
      kind: "oci",
      phase: "running",
      wanted: "running",
      cpus: 1,
      memory: GiB(1),
      on: "worker-0",
      labels: {},
      tags: [],
      needs: { architecture: "x86-64" },
      shape: { kind: "oci", cpus: 1, memory: GiB(1), devices: [] },
      devices: [],
      command: ["sh"],
      args: [],
      env: {},
      services: [],
    };
    assert.throws(
      () => unwrapArrival({ overtaken: runningMachine }, "hibernate", "hibernated"),
      /overtaken/,
    );
    assert.equal(
      unwrapArrival({ overtaken: runningMachine }, "wake", "running").id,
      "mch_ov",
    );
  });

  it("cleans up created resources on partial branch failure and fails nonce verification when guest nonces are missing or duplicated", async () => {
    const stopped: string[] = [];
    const removedMachines: string[] = [];
    const removedDisks: string[] = [];
    let copyCount = 0;

    const source: OciMachine = {
      id: "mch_src",
      name: "src",
      kind: "oci",
      phase: "running",
      wanted: "running",
      cpus: 1,
      memory: GiB(1),
      on: "worker-0",
      labels: {},
      tags: [],
      needs: { architecture: "x86-64" },
      shape: { kind: "oci", cpus: 1, memory: GiB(1), devices: [] },
      devices: [],
      command: ["sh"],
      args: [],
      env: {},
      services: [{ service: "pulse" }],
    };

    const failingClient = {
      machine: {
        capture: async () => ({
          id: "pnt_1",
          kind: "oci",
          of: source.id,
          shape: source.shape,
          disks: { boot: "dsk_boot" },
          ready: true,
          needs: source.needs,
        }),
        device: {
          net: (o: unknown) => o,
          block: (o: unknown) => o,
        },
        create: async (opts: { name: string }) => ({
          arrived: { ...source, id: `mch_${opts.name}`, name: opts.name },
        }),
        stop: async (mid: string) => {
          stopped.push(mid);
        },
        remove: async (mid: string) => {
          removedMachines.push(mid);
        },
        service: () => ({
          unary: async () => encodeJson({ machineId: "mch_src", bootNonce: "same", forkGeneration: 1, entries: [] }),
        }),
      },
      disk: {
        copy: async () => {
          copyCount += 1;
          if (copyCount === 2) {
            throw new Error("simulated disk copy failure");
          }
          return { id: `dsk_copy_${copyCount}` };
        },
        remove: async (did: string) => {
          removedDisks.push(did);
        },
      },
      image: {
        point: async (_p: unknown, o: { disk: { id: string } }) => ({
          kind: "oci",
          point: "pnt_1",
          disk: o.disk.id,
        }),
      },
    } as unknown as Client;

    const orchestrator = new ForkOrchestrator();
    await assert.rejects(
      () =>
        orchestrator.fanoutFork(failingClient, source, {
          count: 2,
          network: "net_1",
          namePrefix: "partial",
        }),
      (error: unknown) => {
        assert.ok(error instanceof ForkPartialFailureError);
        assert.equal(error.cleanedMachines.length, 1);
        assert.equal(error.cleanedDisks.length, 1);
        return true;
      },
    );
    assert.deepEqual(stopped, ["mch_partial-1"]);
    assert.deepEqual(removedMachines, ["mch_partial-1"]);
    assert.deepEqual(removedDisks, ["dsk_copy_1"]);

    // Verify duplicate/missing guest nonces mark nonceVerification as "failed".
    let createSeq = 0;
    const dupNonceClient = {
      ...failingClient,
      disk: {
        copy: async () => ({ id: `dsk_dup_${++copyCount}` }),
        remove: async () => undefined,
      },
      machine: {
        ...failingClient.machine,
        create: async (opts: { name: string }) => ({
          arrived: { ...source, id: `mch_dup_${++createSeq}`, name: opts.name },
        }),
        service: () => ({
          unary: async () =>
            encodeJson({
              machineId: "mch_src",
              bootNonce: "cloned-nonce",
              forkGeneration: 1,
              entries: [],
            }),
        }),
      },
    } as unknown as Client;

    const dupReport = await orchestrator.fanoutFork(dupNonceClient, source, {
      count: 2,
      network: "net_1",
      namePrefix: "dup",
    });
    assert.equal(dupReport.allNoncesDistinct, false);
    assert.equal(dupReport.nonceVerification, "failed");
  });
});
