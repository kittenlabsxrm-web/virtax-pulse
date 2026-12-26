import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GuestServiceContract, Hook, Json, MachineId } from "virtax";
import {
  decodeJson,
  encodeJson,
  METHOD_HOOK_HISTORY,
  METHOD_QUIESCE,
  METHOD_SNAPSHOT,
  METHOD_TAIL_LOGS,
  type GuestConfig,
  type GuestSnapshot,
  type HookAuditEntry,
  type HookHistoryResponse,
  type HookKind,
  type QuiesceRequest,
  type QuiesceResponse,
  type TailLogsRequest,
  type TailLogsResponse,
} from "../protocol/types.js";
import {
  readSystemSample,
  tailLogFiles,
  type RawSystemSample,
} from "./telemetry.js";

export interface CommandResult {
  readonly exitCode: number;
  readonly output: string;
}

export type CommandRunner = (
  command: string,
  timeoutMs: number,
) => Promise<CommandResult>;

export interface PulseGuestAgentOptions {
  readonly initialMachineId?: string;
  readonly initialConfig?: GuestConfig;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly runCommand?: CommandRunner;
  readonly sampleSystem?: () => RawSystemSample;
  readonly maxHistory?: number;
  readonly maxRingLogs?: number;
  readonly platform?: NodeJS.Platform;
}

function defaultRunCommand(
  command: string,
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" ? "cmd.exe" : "sh";
    const args =
      process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    execFile(
      shell,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const combined = [stdout, stderr]
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join("\n");
        if (!error) {
          resolve({ exitCode: 0, output: combined });
          return;
        }
        const numericCode =
          typeof error.code === "number" ? error.code : 1;
        resolve({
          exitCode: numericCode,
          output: combined || error.message,
        });
      },
    );
  });
}

function normalizeConfig(raw: Json | GuestConfig | undefined): GuestConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const quiesceCommand =
    typeof obj.quiesceCommand === "string" && obj.quiesceCommand.trim().length > 0
      ? obj.quiesceCommand.trim()
      : undefined;
  const quiesceTimeoutMs =
    typeof obj.quiesceTimeoutMs === "number" && obj.quiesceTimeoutMs > 0
      ? Math.min(obj.quiesceTimeoutMs, 60_000)
      : 5_000;
  const failOpenOnQuiesce = obj.failOpenOnQuiesce === true;
  const logPaths = Array.isArray(obj.logPaths)
    ? obj.logPaths.filter((item): item is string => typeof item === "string")
    : [];
  const markerPath =
    typeof obj.markerPath === "string" && obj.markerPath.trim().length > 0
      ? obj.markerPath.trim()
      : undefined;
  const maxLogLines =
    typeof obj.maxLogLines === "number" && obj.maxLogLines > 0
      ? Math.min(obj.maxLogLines, 500)
      : 100;
  const tags: Record<string, string> = {};
  if (obj.tags && typeof obj.tags === "object" && !Array.isArray(obj.tags)) {
    for (const [k, v] of Object.entries(obj.tags as Record<string, unknown>)) {
      if (typeof v === "string") {
        tags[k] = v;
      }
    }
  }
  return {
    ...(quiesceCommand !== undefined ? { quiesceCommand } : {}),
    quiesceTimeoutMs,
    failOpenOnQuiesce,
    logPaths,
    ...(markerPath !== undefined ? { markerPath } : {}),
    maxLogLines,
    tags,
  };
}

export function defaultKernelUuid(platform: NodeJS.Platform): string {
  if (platform === "linux") {
    try {
      const value = readFileSync("/proc/sys/kernel/random/uuid", "utf8").trim();
      if (value.length > 0) {
        return value;
      }
    } catch {
      // Fall back to uncached randomUUID if procfs random uuid is unavailable.
    }
  }
  return randomUUID({ disableEntropyCache: true });
}

export class PulseGuestAgent implements GuestServiceContract {
  private machineId: string;
  private config: GuestConfig;
  private bootNonce: string;
  private forkGeneration = 0;
  private seq = 0;
  private lastCaptureAtMs: number | null = null;
  private readonly history: HookAuditEntry[] = [];
  private readonly logRing: string[] = [];
  private readonly ephemeralCache = new Map<string, string>();
  private readonly now: () => number;
  private readonly uuid: () => string;
  private readonly runCommand: CommandRunner;
  private readonly sampleSystem: () => RawSystemSample;
  private readonly maxHistory: number;
  private readonly maxRingLogs: number;
  private readonly platform: NodeJS.Platform;

  constructor(options: PulseGuestAgentOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.uuid = options.uuid ?? (() => defaultKernelUuid(this.platform));
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.sampleSystem =
      options.sampleSystem ?? (() => readSystemSample(this.platform));
    this.maxHistory = options.maxHistory ?? 200;
    this.maxRingLogs = options.maxRingLogs ?? 200;
    this.machineId = options.initialMachineId ?? "mch_uninitialized";
    this.config = normalizeConfig(options.initialConfig);
    this.bootNonce = this.uuid();
  }

  get currentMachineId(): string {
    return this.machineId;
  }

  get currentBootNonce(): string {
    return this.bootNonce;
  }

  get currentForkGeneration(): number {
    return this.forkGeneration;
  }

  get ephemeralCacheSize(): number {
    return this.ephemeralCache.size;
  }

  setEphemeralCache(key: string, value: string): void {
    this.ephemeralCache.set(key, value);
  }

  private pushLog(line: string): void {
    this.logRing.push(line);
    if (this.logRing.length > this.maxRingLogs) {
      this.logRing.splice(0, this.logRing.length - this.maxRingLogs);
    }
  }

  private recordHook(
    kind: HookKind,
    durationMs: number,
    details: Record<string, unknown>,
  ): HookAuditEntry {
    this.seq += 1;
    const entry: HookAuditEntry = {
      seq: this.seq,
      kind,
      atIso: new Date(this.now()).toISOString(),
      durationMs,
      machineId: this.machineId,
      forkGeneration: this.forkGeneration,
      bootNonce: this.bootNonce,
      details,
    };
    this.history.push(entry);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
    this.pushLog(
      `${entry.atIso} hook=${kind} seq=${entry.seq} gen=${entry.forkGeneration} nonce=${entry.bootNonce.slice(0, 8)} durMs=${durationMs}`,
    );
    return entry;
  }

  private writeMarker(payload: Record<string, unknown>): string | null {
    if (!this.config.markerPath) {
      return null;
    }
    try {
      mkdirSync(dirname(this.config.markerPath), { recursive: true });
      writeFileSync(
        this.config.markerPath,
        JSON.stringify(payload, null, 2),
        "utf8",
      );
      return this.config.markerPath;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushLog(`marker write failed: ${message}`);
      return null;
    }
  }

  async init(request: {
    config: Json;
    machine: MachineId;
    why: "started" | "config-changed";
  }): Promise<void> {
    const start = this.now();
    this.machineId = request.machine;
    this.config = normalizeConfig(request.config);
    if (request.why === "started" && this.history.length === 0) {
      this.bootNonce = this.uuid();
    }
    const elapsed = Math.max(0, this.now() - start);
    this.recordHook("init", elapsed, {
      why: request.why,
      hasQuiesceCommand: Boolean(this.config.quiesceCommand),
      logPathCount: this.config.logPaths?.length ?? 0,
      hasMarkerPath: Boolean(this.config.markerPath),
    });
  }

  async hook(request: { moment: Hook }): Promise<void> {
    const start = this.now();
    if (request.moment === "before-capture") {
      const result = await this.performQuiesce("before-capture", true);
      this.lastCaptureAtMs = this.now();
      this.recordHook("before-capture", Math.max(0, this.now() - start), {
        ok: result.ok,
        synced: result.synced,
        commandRan: result.commandRan,
        commandExitCode: result.commandExitCode,
        commandOutput: result.commandOutput,
        markerPath: result.markerPath,
      });
      if (!result.ok && !this.config.failOpenOnQuiesce) {
        throw new Error(
          `before-capture quiesce failed (synced=${result.synced}, commandExitCode=${result.commandExitCode})`,
        );
      }
      return;
    }

    if (request.moment === "after-start-from-point") {
      const previousNonce = this.bootNonce;
      const clearedEntries = this.ephemeralCache.size;
      this.ephemeralCache.clear();
      this.forkGeneration += 1;
      this.bootNonce = this.uuid();
      const markerPath = this.writeMarker({
        event: "after-start-from-point",
        machineId: this.machineId,
        previousNonce,
        newNonce: this.bootNonce,
        forkGeneration: this.forkGeneration,
        atIso: new Date(this.now()).toISOString(),
      });
      this.recordHook(
        "after-start-from-point",
        Math.max(0, this.now() - start),
        {
          previousNonce,
          newNonce: this.bootNonce,
          forkGeneration: this.forkGeneration,
          clearedEphemeralCacheEntries: clearedEntries,
          markerPath,
        },
      );
      return;
    }

    if (request.moment === "after-wake") {
      const wokeAtMs = this.now();
      const hibernatedDurationMs =
        this.lastCaptureAtMs !== null
          ? Math.max(0, wokeAtMs - this.lastCaptureAtMs)
          : null;
      const markerPath = this.writeMarker({
        event: "after-wake",
        machineId: this.machineId,
        bootNonce: this.bootNonce,
        forkGeneration: this.forkGeneration,
        hibernatedDurationMs,
        atIso: new Date(wokeAtMs).toISOString(),
      });
      this.recordHook("after-wake", Math.max(0, this.now() - start), {
        hibernatedDurationMs,
        markerPath,
      });
    }
  }

  async performQuiesce(
    reason = "manual",
    runConfiguredCommand = true,
  ): Promise<QuiesceResponse> {
    const start = this.now();
    let synced = false;
    if (this.platform === "linux") {
      const syncResult = await this.runCommand("sync", 5_000);
      synced = syncResult.exitCode === 0;
    }

    let commandRan = false;
    let commandExitCode: number | null = null;
    let commandOutput = "";
    if (runConfiguredCommand && this.config.quiesceCommand) {
      commandRan = true;
      const cmdResult = await this.runCommand(
        this.config.quiesceCommand,
        this.config.quiesceTimeoutMs ?? 5_000,
      );
      commandExitCode = cmdResult.exitCode;
      commandOutput = cmdResult.output;
    }

    const atIso = new Date(this.now()).toISOString();
    const markerPath = this.writeMarker({
      event: "quiesce",
      reason,
      machineId: this.machineId,
      bootNonce: this.bootNonce,
      forkGeneration: this.forkGeneration,
      synced,
      commandRan,
      commandExitCode,
      atIso,
    });

    const ok =
      (this.platform !== "linux" || synced) &&
      (!commandRan || commandExitCode === 0);

    return {
      ok,
      machineId: this.machineId,
      synced,
      commandRan,
      commandExitCode,
      commandOutput,
      markerPath,
      durationMs: Math.max(0, this.now() - start),
      atIso,
    };
  }

  snapshot(): GuestSnapshot {
    const sample = this.sampleSystem();
    const lastHook =
      this.history.length > 0 ? this.history[this.history.length - 1] : null;
    return {
      machineId: this.machineId,
      hostname: sample.hostname,
      bootNonce: this.bootNonce,
      forkGeneration: this.forkGeneration,
      capturedAtIso: new Date(this.now()).toISOString(),
      uptimeSec: sample.uptimeSec,
      loadAvg: sample.loadAvg,
      memory: sample.memory,
      cpu: sample.cpu,
      openFds: sample.openFds,
      lastHook,
      hookCount: this.history.length,
      tags: this.config.tags ?? {},
      source: sample.source,
    };
  }

  hookHistory(): HookHistoryResponse {
    return {
      machineId: this.machineId,
      bootNonce: this.bootNonce,
      forkGeneration: this.forkGeneration,
      entries: [...this.history],
    };
  }

  tailLogs(maxLines?: number): TailLogsResponse {
    const limit = maxLines ?? this.config.maxLogLines ?? 100;
    return {
      machineId: this.machineId,
      lines: tailLogFiles(this.config.logPaths ?? [], this.logRing, limit),
    };
  }

  /**
   * Simulates a forked VM clone carrying the exact memory state (history,
   * forkGeneration, ephemeralCache, config) of this agent at snapshot time,
   * useful for local verification without Linux KVM.
   */
  cloneForFork(newMachineId: string): PulseGuestAgent {
    const cloned = new PulseGuestAgent({
      initialMachineId: newMachineId,
      initialConfig: this.config,
      now: this.now,
      uuid: this.uuid,
      runCommand: this.runCommand,
      sampleSystem: this.sampleSystem,
      maxHistory: this.maxHistory,
      maxRingLogs: this.maxRingLogs,
      platform: this.platform,
    });
    cloned.bootNonce = this.bootNonce;
    cloned.forkGeneration = this.forkGeneration;
    cloned.seq = this.seq;
    cloned.lastCaptureAtMs = this.lastCaptureAtMs;
    cloned.history.push(...this.history);
    cloned.logRing.push(...this.logRing);
    for (const [k, v] of this.ephemeralCache.entries()) {
      cloned.ephemeralCache.set(k, v);
    }
    return cloned;
  }

  methods(): Readonly<Record<string, (request: Uint8Array) => Promise<Uint8Array>>> {
    return {
      [METHOD_SNAPSHOT]: async () => encodeJson(this.snapshot()),
      [METHOD_HOOK_HISTORY]: async () => encodeJson(this.hookHistory()),
      [METHOD_QUIESCE]: async (bytes) => {
        const req = decodeJson<QuiesceRequest>(bytes);
        const res = await this.performQuiesce(
          req.reason ?? "rpc",
          req.runCommand ?? true,
        );
        return encodeJson(res);
      },
      [METHOD_TAIL_LOGS]: async (bytes) => {
        const req = decodeJson<TailLogsRequest>(bytes);
        return encodeJson(this.tailLogs(req.maxLines));
      },
    };
  }
}
