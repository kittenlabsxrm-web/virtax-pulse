import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connect, GiB, type Machine } from "virtax";
import { control } from "virtax/testing";
import { MeteringLedger } from "../src/control/meter.js";
import { ForkOrchestrator } from "../src/control/orchestrator.js";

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
});
