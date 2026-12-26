import type { Client, ClusterEvent, Disk, Machine, Phase } from "virtax";
import {
  renderPrometheusMetrics,
  type HostImdsCounters,
  type MeterMetricSample,
} from "../host/prometheus.js";

const GIB = 1024 * 1024 * 1024;

interface MachineLedgerEntry {
  machineId: string;
  name: string;
  tenant: string;
  cpus: number;
  memoryBytes: number;
  phase: Phase;
  lastUpdatedMs: number;
  removed: boolean;
  phaseMs: Record<Phase, number>;
  vcpuMs: number;
  memoryByteMs: number;
  captures: number;
  forks: number;
}

export interface MachineUsageSummary {
  readonly machineId: string;
  readonly name: string;
  readonly tenant: string;
  readonly phase: Phase;
  readonly removed: boolean;
  readonly cpus: number;
  readonly memoryGib: number;
  readonly runningSeconds: number;
  readonly pausedSeconds: number;
  readonly hibernatedSeconds: number;
  readonly stoppedSeconds: number;
  readonly vcpuSeconds: number;
  readonly memoryGibSeconds: number;
  readonly hibernateSavingsRatio: number;
  readonly captures: number;
  readonly forks: number;
}

export interface TenantUsageSummary {
  readonly tenant: string;
  readonly machineCount: number;
  readonly vcpuSeconds: number;
  readonly memoryGibSeconds: number;
  readonly hibernatedSeconds: number;
  readonly captures: number;
  readonly forks: number;
}

export interface MeteringSnapshot {
  readonly capturedAtIso: string;
  readonly totalMachines: number;
  readonly totalDisks: number;
  readonly totalDiskBytes: number;
  readonly totalPoints: number;
  readonly totalVcpuSeconds: number;
  readonly totalMemoryGibSeconds: number;
  readonly machines: readonly MachineUsageSummary[];
  readonly tenants: readonly TenantUsageSummary[];
}

export interface MeteringLedgerOptions {
  readonly now?: () => number;
  readonly tenantLabelKey?: string;
}

export class MeteringLedger {
  private readonly machines = new Map<string, MachineLedgerEntry>();
  private readonly disks = new Map<string, number>();
  private readonly points = new Set<string>();
  private readonly now: () => number;
  private readonly tenantLabelKey: string;
  private lastEventSeq = 0;

  constructor(options: MeteringLedgerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.tenantLabelKey = options.tenantLabelKey ?? "tenant";
  }

  get cursor(): number {
    return this.lastEventSeq;
  }

  private accrue(entry: MachineLedgerEntry, untilMs: number): void {
    const deltaMs = Math.max(0, untilMs - entry.lastUpdatedMs);
    if (deltaMs > 0 && !entry.removed) {
      entry.phaseMs[entry.phase] += deltaMs;
      if (entry.phase === "running" || entry.phase === "paused") {
        entry.vcpuMs += deltaMs * entry.cpus;
        entry.memoryByteMs += deltaMs * entry.memoryBytes;
      }
    }
    entry.lastUpdatedMs = Math.max(entry.lastUpdatedMs, untilMs);
  }

  recordMachine(machine: Machine, atMs?: number): void {
    const ts = atMs ?? this.now();
    const tenant =
      machine.labels?.[this.tenantLabelKey] ?? "default";
    const existing = this.machines.get(machine.id);
    if (existing) {
      if (existing.removed) {
        return;
      }
      if (ts < existing.lastUpdatedMs) {
        existing.name = machine.name ?? machine.id;
        existing.tenant = tenant;
        existing.cpus = machine.cpus;
        existing.memoryBytes = machine.memory;
        return;
      }
      this.accrue(existing, ts);
      existing.name = machine.name ?? machine.id;
      existing.tenant = tenant;
      existing.cpus = machine.cpus;
      existing.memoryBytes = machine.memory;
      existing.phase = machine.phase;
      return;
    }
    this.machines.set(machine.id, {
      machineId: machine.id,
      name: machine.name ?? machine.id,
      tenant,
      cpus: machine.cpus,
      memoryBytes: machine.memory,
      phase: machine.phase,
      lastUpdatedMs: ts,
      removed: false,
      phaseMs: {
        running: 0,
        paused: 0,
        hibernated: 0,
        stopped: 0,
      },
      vcpuMs: 0,
      memoryByteMs: 0,
      captures: 0,
      forks: 0,
    });
  }

  recordDisk(disk: Disk): void {
    this.disks.set(disk.id, disk.size);
  }

  recordFork(machineId: string): void {
    const existing = this.machines.get(machineId);
    if (existing) {
      existing.forks += 1;
    }
  }

  async bootstrap(client: Client): Promise<void> {
    const ts = this.now();
    const [machines, disks, points] = await Promise.all([
      client.machine.list(),
      client.disk.list(),
      client.point.list(),
    ]);
    for (const m of machines) {
      this.recordMachine(m, ts);
    }
    for (const d of disks) {
      this.recordDisk(d);
    }
    for (const p of points) {
      this.points.add(p.id);
    }
  }

  applyEvent(event: ClusterEvent): void {
    if (event.at > 0 && event.at <= this.lastEventSeq) {
      return;
    }
    const ts = event.time.getTime();
    if (event.at > this.lastEventSeq) {
      this.lastEventSeq = event.at;
    }

    switch (event.what) {
      case "machine-created": {
        if (!this.machines.has(event.machine)) {
          this.machines.set(event.machine, {
            machineId: event.machine,
            name: event.machine,
            tenant: "default",
            cpus: 1,
            memoryBytes: GIB,
            phase: "stopped",
            lastUpdatedMs: ts,
            removed: false,
            phaseMs: { running: 0, paused: 0, hibernated: 0, stopped: 0 },
            vcpuMs: 0,
            memoryByteMs: 0,
            captures: 0,
            forks: 0,
          });
        }
        break;
      }
      case "machine-phase": {
        let entry = this.machines.get(event.machine);
        if (!entry) {
          entry = {
            machineId: event.machine,
            name: event.machine,
            tenant: "default",
            cpus: 1,
            memoryBytes: GIB,
            phase: event.from,
            lastUpdatedMs: ts,
            removed: false,
            phaseMs: { running: 0, paused: 0, hibernated: 0, stopped: 0 },
            vcpuMs: 0,
            memoryByteMs: 0,
            captures: 0,
            forks: 0,
          };
          this.machines.set(event.machine, entry);
        }
        if (entry.removed || ts < entry.lastUpdatedMs) {
          break;
        }
        this.accrue(entry, ts);
        entry.phase = event.to;
        break;
      }
      case "machine-removed": {
        const entry = this.machines.get(event.machine);
        if (entry && !entry.removed && ts >= entry.lastUpdatedMs) {
          this.accrue(entry, ts);
          entry.removed = true;
        }
        break;
      }
      case "disk-created": {
        if (!this.disks.has(event.disk)) {
          this.disks.set(event.disk, 0);
        }
        break;
      }
      case "disk-removed": {
        this.disks.delete(event.disk);
        break;
      }
      case "point-captured": {
        this.points.add(event.point);
        const entry = this.machines.get(event.of);
        if (entry) {
          entry.captures += 1;
        }
        break;
      }
      case "point-removed": {
        this.points.delete(event.point);
        break;
      }
      default:
        break;
    }
  }

  async watch(
    client: Client,
    signal?: AbortSignal,
    options: { syncMetadataOnCreate?: boolean } = {},
  ): Promise<void> {
    const sync = options.syncMetadataOnCreate ?? true;
    for await (const event of client.events.watch({
      after: this.lastEventSeq > 0 ? this.lastEventSeq : undefined,
      signal,
    })) {
      this.applyEvent(event);
      if (sync && (event.what === "machine-created" || event.what === "disk-ready")) {
        try {
          if (event.what === "machine-created") {
            const m = await client.machine.get(event.machine);
            this.recordMachine(m, event.time.getTime());
          } else if (event.what === "disk-ready") {
            const d = await client.disk.get(event.disk);
            this.recordDisk(d);
          }
        } catch {
          // Resource may have already been removed before follow-up fetch.
        }
      }
    }
  }

  snapshot(nowMs?: number): MeteringSnapshot {
    const ts = nowMs ?? this.now();
    const machineSummaries: MachineUsageSummary[] = [];
    const tenantMap = new Map<
      string,
      {
        machineCount: number;
        vcpuSeconds: number;
        memoryGibSeconds: number;
        hibernatedSeconds: number;
        captures: number;
        forks: number;
      }
    >();

    let totalVcpuSeconds = 0;
    let totalMemoryGibSeconds = 0;

    for (const entry of this.machines.values()) {
      const extraMs =
        !entry.removed && ts > entry.lastUpdatedMs
          ? ts - entry.lastUpdatedMs
          : 0;
      const runningMs =
        entry.phaseMs.running + (entry.phase === "running" ? extraMs : 0);
      const pausedMs =
        entry.phaseMs.paused + (entry.phase === "paused" ? extraMs : 0);
      const hibernatedMs =
        entry.phaseMs.hibernated + (entry.phase === "hibernated" ? extraMs : 0);
      const stoppedMs =
        entry.phaseMs.stopped + (entry.phase === "stopped" ? extraMs : 0);

      const runningSec = runningMs / 1000;
      const pausedSec = pausedMs / 1000;
      const hibernatedSec = hibernatedMs / 1000;
      const stoppedSec = stoppedMs / 1000;
      const activeSec = runningSec + pausedSec;
      const extraActiveMs =
        entry.phase === "running" || entry.phase === "paused" ? extraMs : 0;
      const memoryGib = entry.memoryBytes / GIB;
      const vcpuSeconds = (entry.vcpuMs + extraActiveMs * entry.cpus) / 1000;
      const memoryGibSeconds =
        (entry.memoryByteMs + extraActiveMs * entry.memoryBytes) / (1000 * GIB);
      const totalAliveSec = activeSec + hibernatedSec;
      const hibernateSavingsRatio =
        totalAliveSec > 0 ? hibernatedSec / totalAliveSec : 0;

      totalVcpuSeconds += vcpuSeconds;
      totalMemoryGibSeconds += memoryGibSeconds;

      machineSummaries.push({
        machineId: entry.machineId,
        name: entry.name,
        tenant: entry.tenant,
        phase: entry.phase,
        removed: entry.removed,
        cpus: entry.cpus,
        memoryGib,
        runningSeconds: runningSec,
        pausedSeconds: pausedSec,
        hibernatedSeconds: hibernatedSec,
        stoppedSeconds: stoppedSec,
        vcpuSeconds,
        memoryGibSeconds,
        hibernateSavingsRatio,
        captures: entry.captures,
        forks: entry.forks,
      });

      const agg = tenantMap.get(entry.tenant) ?? {
        machineCount: 0,
        vcpuSeconds: 0,
        memoryGibSeconds: 0,
        hibernatedSeconds: 0,
        captures: 0,
        forks: 0,
      };
      agg.machineCount += 1;
      agg.vcpuSeconds += vcpuSeconds;
      agg.memoryGibSeconds += memoryGibSeconds;
      agg.hibernatedSeconds += hibernatedSec;
      agg.captures += entry.captures;
      agg.forks += entry.forks;
      tenantMap.set(entry.tenant, agg);
    }

    let totalDiskBytes = 0;
    for (const size of this.disks.values()) {
      totalDiskBytes += size;
    }

    const tenants: TenantUsageSummary[] = [...tenantMap.entries()]
      .map(([tenant, agg]) => ({ tenant, ...agg }))
      .sort((a, b) => b.vcpuSeconds - a.vcpuSeconds);

    return {
      capturedAtIso: new Date(ts).toISOString(),
      totalMachines: machineSummaries.length,
      totalDisks: this.disks.size,
      totalDiskBytes,
      totalPoints: this.points.size,
      totalVcpuSeconds,
      totalMemoryGibSeconds,
      machines: machineSummaries,
      tenants,
    };
  }

  toMeterSamples(nowMs?: number): MeterMetricSample[] {
    const snap = this.snapshot(nowMs);
    return snap.machines.map((m) => ({
      machineId: m.machineId,
      machineName: m.name,
      vcpuSeconds: m.vcpuSeconds,
      memoryGibSeconds: m.memoryGibSeconds,
      phaseSeconds: {
        running: m.runningSeconds,
        paused: m.pausedSeconds,
        hibernated: m.hibernatedSeconds,
        stopped: m.stoppedSeconds,
      },
    }));
  }

  toPrometheus(
    nowMs?: number,
    imds: HostImdsCounters = {
      requestsTotal: 0,
      tokensIssuedTotal: 0,
      authFailuresTotal: 0,
      guestProxyErrorsTotal: 0,
    },
  ): string {
    return renderPrometheusMetrics({
      imds,
      guests: [],
      meter: this.toMeterSamples(nowMs),
    });
  }

  formatTable(nowMs?: number): string {
    const snap = this.snapshot(nowMs);
    const header =
      "MACHINE              TENANT     PHASE       vCPU-s    GiB-s    HIB%   CAPS  FORKS";
    const rule = "-".repeat(header.length);
    const rows = snap.machines.map((m) => {
      const name = (m.name || m.machineId).slice(0, 20).padEnd(20);
      const tenant = m.tenant.slice(0, 10).padEnd(10);
      const phase = (m.removed ? "removed" : m.phase).padEnd(11);
      const vcpu = m.vcpuSeconds.toFixed(2).padStart(7);
      const mem = m.memoryGibSeconds.toFixed(2).padStart(8);
      const hib = `${(m.hibernateSavingsRatio * 100).toFixed(1)}%`.padStart(6);
      const caps = String(m.captures).padStart(5);
      const forks = String(m.forks).padStart(6);
      return `${name} ${tenant} ${phase} ${vcpu} ${mem} ${hib} ${caps} ${forks}`;
    });
    return [header, rule, ...rows].join("\n");
  }
}
