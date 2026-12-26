import type {
  Arrival,
  Client,
  Device,
  Machine,
  NetState,
  Network,
  OciMachine,
  Point,
  Ref,
} from "virtax";
import {
  decodeJson,
  encodeJson,
  METHOD_HOOK_HISTORY,
  PULSE_SERVICE_NAME,
  type HookAuditEntry,
  type HookHistoryResponse,
} from "../protocol/types.js";

export interface VerifiedCaptureResult {
  readonly point: Point;
  readonly captureMs: number;
  readonly preCaptureHook: HookAuditEntry | null;
}

export interface ForkBranchResult {
  readonly machine: Machine;
  readonly readyMs: number;
  readonly bootNonce: string | null;
  readonly forkGeneration: number | null;
  readonly afterForkHook: HookAuditEntry | null;
}

export interface FanoutForkOptions {
  readonly count: number;
  readonly network: Ref<Network>;
  readonly namePrefix?: string;
  readonly copyDataDisks?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly tags?: readonly string[];
  readonly guestServiceName?: string;
}

export interface FanoutForkReport {
  readonly sourceMachineId: string;
  readonly sourceBootNonce: string | null;
  readonly point: Point;
  readonly captureMs: number;
  readonly branches: readonly ForkBranchResult[];
  readonly p50ReadyMs: number;
  readonly p99ReadyMs: number;
  readonly totalMs: number;
  readonly allNoncesDistinct: boolean;
}

export interface HibernateCycleResult {
  readonly machineId: string;
  readonly hibernateMs: number;
  readonly wakeMs: number;
  readonly afterWakeHook: HookAuditEntry | null;
}

function unwrapArrival(arrival: Arrival, action: string): Machine {
  if ("arrived" in arrival) {
    return arrival.arrived;
  }
  if ("calledOff" in arrival) {
    throw new Error(`${action} called off (${arrival.doing}): ${arrival.why}`);
  }
  return arrival.overtaken;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

function hasGuestService(machine: Machine, serviceName: string): boolean {
  if (machine.kind !== "oci") {
    return false;
  }
  return (machine as OciMachine).services.some(
    (svc) => svc.service === serviceName,
  );
}

async function fetchHookHistory(
  client: Client,
  machine: Machine,
  serviceName: string,
): Promise<HookHistoryResponse | null> {
  if (!hasGuestService(machine, serviceName)) {
    return null;
  }
  try {
    const bytes = await client.machine
      .service(machine.id, serviceName)
      .unary(METHOD_HOOK_HISTORY, encodeJson({}));
    return decodeJson<HookHistoryResponse>(bytes);
  } catch {
    return null;
  }
}

function latestHook(
  history: HookHistoryResponse | null,
  kind: HookAuditEntry["kind"],
): HookAuditEntry | null {
  if (!history) {
    return null;
  }
  for (let i = history.entries.length - 1; i >= 0; i -= 1) {
    if (history.entries[i].kind === kind) {
      return history.entries[i];
    }
  }
  return null;
}

export class ForkOrchestrator {
  private readonly guestServiceName: string;

  constructor(options: { guestServiceName?: string } = {}) {
    this.guestServiceName = options.guestServiceName ?? PULSE_SERVICE_NAME;
  }

  async verifiedCapture(
    client: Client,
    machine: Machine,
    options: { name?: string; labels?: Readonly<Record<string, string>> } = {},
  ): Promise<VerifiedCaptureResult> {
    const start = performance.now();
    const point = await client.machine.capture(
      machine,
      {
        name: options.name ?? `${machine.name ?? machine.id}-pt-${Date.now()}`,
        ...(options.labels ? { labels: options.labels } : {}),
      },
      { wait: true },
    );
    const captureMs = Number((performance.now() - start).toFixed(2));
    const history = await fetchHookHistory(
      client,
      machine,
      this.guestServiceName,
    );
    return {
      point,
      captureMs,
      preCaptureHook: latestHook(history, "before-capture"),
    };
  }

  async fanoutFork(
    client: Client,
    source: Machine,
    options: FanoutForkOptions,
  ): Promise<FanoutForkReport> {
    if (options.count < 1) {
      throw new Error("count must be at least 1");
    }
    const serviceName = options.guestServiceName ?? this.guestServiceName;
    const totalStart = performance.now();
    const sourceHistoryBefore = await fetchHookHistory(
      client,
      source,
      serviceName,
    );

    const capture = await this.verifiedCapture(client, source, {
      name: `${options.namePrefix ?? source.name ?? source.id}-fork-pt`,
      ...(options.labels ? { labels: options.labels } : {}),
    });
    const point = capture.point;
    const bootDiskId = point.disks["boot"];
    if (!bootDiskId) {
      throw new Error(`point ${point.id} has no boot disk`);
    }

    const netState = source.devices.find(
      (dev): dev is NetState => dev.kind === "net",
    );
    const netName = netState?.name ?? "main";
    const egress = netState?.egress;
    const copyDataDisks = options.copyDataDisks ?? true;
    const prefix = options.namePrefix ?? `${source.name ?? source.id}-branch`;

    const branchPromises = Array.from({ length: options.count }, async (_, idx) => {
      const branchStart = performance.now();
      const branchName = `${prefix}-${idx + 1}`;
      const bootCopy = await client.disk.copy(
        bootDiskId,
        { name: `${branchName}-boot` },
        { wait: true },
      );

      const devices: Device[] = [
        client.machine.device.net({
          name: netName,
          network: options.network,
          ...(egress !== undefined ? { egress } : {}),
        }),
      ];

      if (copyDataDisks) {
        for (const existing of source.shape.devices) {
          if (existing.kind === "block" && existing.name !== "boot") {
            const diskId = point.disks[existing.name];
            if (!diskId) {
              continue;
            }
            const dataCopy = await client.disk.copy(
              diskId,
              { name: `${branchName}-${existing.name}` },
              { wait: true },
            );
            devices.push(
              client.machine.device.block({
                name: existing.name,
                disk: dataCopy,
                ...(existing.mountAt ? { mountAt: existing.mountAt } : {}),
              }),
            );
          }
        }
      }

      const baseOptions = {
        name: branchName,
        devices,
        ...(options.labels ? { labels: options.labels } : {}),
        ...(options.tags ? { tags: options.tags } : {}),
      };
      const arrival =
        point.kind === "oci"
          ? await client.machine.create(
              {
                ...baseOptions,
                from: await client.image.point(point, { disk: bootCopy }),
              },
              { wait: true },
            )
          : await client.machine.create(
              {
                ...baseOptions,
                from: await client.image.point(point, { disk: bootCopy }),
              },
              { wait: true },
            );
      const machine = unwrapArrival(arrival, `fork ${branchName}`);
      const readyMs = Number((performance.now() - branchStart).toFixed(2));
      const history = await fetchHookHistory(client, machine, serviceName);
      return {
        machine,
        readyMs,
        bootNonce: history?.bootNonce ?? null,
        forkGeneration: history?.forkGeneration ?? null,
        afterForkHook: latestHook(history, "after-start-from-point"),
      } satisfies ForkBranchResult;
    });

    const branches = await Promise.all(branchPromises);
    const latencies = branches.map((b) => b.readyMs);
    const observedNonces = branches
      .map((b) => b.bootNonce)
      .filter((n): n is string => n !== null);
    const uniqueNonces = new Set(observedNonces);
    const sourceNonce = sourceHistoryBefore?.bootNonce ?? null;
    const allNoncesDistinct =
      observedNonces.length === 0
        ? true
        : uniqueNonces.size === observedNonces.length &&
          (sourceNonce === null || !uniqueNonces.has(sourceNonce));

    return {
      sourceMachineId: source.id,
      sourceBootNonce: sourceNonce,
      point,
      captureMs: capture.captureMs,
      branches,
      p50ReadyMs: percentile(latencies, 50),
      p99ReadyMs: percentile(latencies, 99),
      totalMs: Number((performance.now() - totalStart).toFixed(2)),
      allNoncesDistinct,
    };
  }

  async hibernateCycle(
    client: Client,
    machine: Machine,
    options: { guestServiceName?: string } = {},
  ): Promise<HibernateCycleResult> {
    const serviceName = options.guestServiceName ?? this.guestServiceName;
    const hibStart = performance.now();
    const hibArrival = await client.machine.hibernate(machine, { wait: true });
    unwrapArrival(hibArrival, "hibernate");
    const hibernateMs = Number((performance.now() - hibStart).toFixed(2));

    const wakeStart = performance.now();
    const wakeArrival = await client.machine.wake(machine, { wait: true });
    const woke = unwrapArrival(wakeArrival, "wake");
    const wakeMs = Number((performance.now() - wakeStart).toFixed(2));

    const history = await fetchHookHistory(client, woke, serviceName);
    return {
      machineId: woke.id,
      hibernateMs,
      wakeMs,
      afterWakeHook: latestHook(history, "after-wake"),
    };
  }
}
