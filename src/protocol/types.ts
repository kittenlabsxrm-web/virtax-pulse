export const PULSE_SERVICE_NAME = "pulse";
export const PULSE_HOST_SERVICE_NAME = "pulse-imds";

export const METHOD_SNAPSHOT = "/pulse.v1.Agent/Snapshot";
export const METHOD_HOOK_HISTORY = "/pulse.v1.Agent/HookHistory";
export const METHOD_QUIESCE = "/pulse.v1.Agent/Quiesce";
export const METHOD_TAIL_LOGS = "/pulse.v1.Agent/TailLogs";

export type HookKind =
  | "init"
  | "before-capture"
  | "after-start-from-point"
  | "after-wake";

export interface GuestConfig {
  readonly quiesceCommand?: string;
  readonly quiesceTimeoutMs?: number;
  readonly failOpenOnQuiesce?: boolean;
  readonly logPaths?: readonly string[];
  readonly markerPath?: string;
  readonly maxLogLines?: number;
  readonly tags?: Readonly<Record<string, string>>;
}

export interface HookAuditEntry {
  readonly seq: number;
  readonly kind: HookKind;
  readonly atIso: string;
  readonly durationMs: number;
  readonly machineId: string;
  readonly forkGeneration: number;
  readonly bootNonce: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface GuestMemoryInfo {
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly availableBytes: number;
  readonly usedBytes: number;
  readonly rssBytes: number;
}

export interface GuestCpuInfo {
  readonly cores: number;
  readonly processUserMicros: number;
  readonly processSystemMicros: number;
}

export interface GuestSnapshot {
  readonly machineId: string;
  readonly hostname: string;
  readonly bootNonce: string;
  readonly forkGeneration: number;
  readonly capturedAtIso: string;
  readonly uptimeSec: number;
  readonly loadAvg: readonly [number, number, number];
  readonly memory: GuestMemoryInfo;
  readonly cpu: GuestCpuInfo;
  readonly openFds: number | null;
  readonly lastHook: HookAuditEntry | null;
  readonly hookCount: number;
  readonly tags: Readonly<Record<string, string>>;
  readonly source: "procfs" | "node-os";
}

export interface HookHistoryResponse {
  readonly machineId: string;
  readonly bootNonce: string;
  readonly forkGeneration: number;
  readonly entries: readonly HookAuditEntry[];
}

export interface QuiesceRequest {
  readonly reason?: string;
  readonly runCommand?: boolean;
}

export interface QuiesceResponse {
  readonly ok: boolean;
  readonly machineId: string;
  readonly synced: boolean;
  readonly commandRan: boolean;
  readonly commandExitCode: number | null;
  readonly commandOutput: string;
  readonly markerPath: string | null;
  readonly durationMs: number;
  readonly atIso: string;
}

export interface LogLine {
  readonly source: string;
  readonly line: string;
}

export interface TailLogsRequest {
  readonly maxLines?: number;
}

export interface TailLogsResponse {
  readonly machineId: string;
  readonly lines: readonly LogLine[];
}

export interface InstanceIdentityDocument {
  readonly machineId: string;
  readonly name: string;
  readonly kind: string;
  readonly phase: string;
  readonly worker: string;
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly localIpv4: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly tags: readonly string[];
  readonly issuedAt: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeJson<T>(value: T): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

export function decodeJson<T>(bytes: Uint8Array): T {
  if (bytes.byteLength === 0) {
    return {} as T;
  }
  return JSON.parse(textDecoder.decode(bytes)) as T;
}
