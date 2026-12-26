import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import type {
  GuestCpuInfo,
  GuestMemoryInfo,
  LogLine,
} from "../protocol/types.js";

export interface RawSystemSample {
  readonly hostname: string;
  readonly uptimeSec: number;
  readonly loadAvg: readonly [number, number, number];
  readonly memory: GuestMemoryInfo;
  readonly cpu: GuestCpuInfo;
  readonly openFds: number | null;
  readonly source: "procfs" | "node-os";
}

function parseMeminfo(content: string): GuestMemoryInfo | null {
  const values = new Map<string, number>();
  for (const line of content.split("\n")) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line.trim());
    if (match) {
      values.set(match[1], Number(match[2]) * 1024);
    }
  }
  const totalBytes = values.get("MemTotal");
  const freeBytes = values.get("MemFree");
  if (totalBytes === undefined || freeBytes === undefined) {
    return null;
  }
  const availableBytes = values.get("MemAvailable") ?? freeBytes;
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return {
    totalBytes,
    freeBytes,
    availableBytes,
    usedBytes,
    rssBytes: process.memoryUsage().rss,
  };
}

function parseLoadavg(content: string): [number, number, number] | null {
  const parts = content.trim().split(/\s+/);
  if (parts.length < 3) {
    return null;
  }
  const l1 = Number(parts[0]);
  const l5 = Number(parts[1]);
  const l15 = Number(parts[2]);
  if (!Number.isFinite(l1) || !Number.isFinite(l5) || !Number.isFinite(l15)) {
    return null;
  }
  return [l1, l5, l15];
}

function parseUptime(content: string): number | null {
  const first = content.trim().split(/\s+/)[0];
  const val = Number(first);
  return Number.isFinite(val) ? val : null;
}

export function readSystemSample(
  platform: NodeJS.Platform = process.platform,
): RawSystemSample {
  const cpuUsage = process.cpuUsage();
  const cpu: GuestCpuInfo = {
    cores: os.cpus().length || 1,
    processUserMicros: cpuUsage.user,
    processSystemMicros: cpuUsage.system,
  };
  const fallbackLoad = os.loadavg();
  const fallbackTotal = os.totalmem();
  const fallbackFree = os.freemem();

  if (platform === "linux") {
    try {
      const meminfo = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
      const loadavg = parseLoadavg(readFileSync("/proc/loadavg", "utf8"));
      const uptimeSec = parseUptime(readFileSync("/proc/uptime", "utf8"));
      let openFds: number | null = null;
      try {
        openFds = readdirSync("/proc/self/fd").length;
      } catch {
        openFds = null;
      }
      if (meminfo && loadavg && uptimeSec !== null) {
        return {
          hostname: os.hostname(),
          uptimeSec,
          loadAvg: loadavg,
          memory: meminfo,
          cpu,
          openFds,
          source: "procfs",
        };
      }
    } catch {
      // Fall back to node:os when /proc is unavailable.
    }
  }

  return {
    hostname: os.hostname(),
    uptimeSec: os.uptime(),
    loadAvg: [fallbackLoad[0] ?? 0, fallbackLoad[1] ?? 0, fallbackLoad[2] ?? 0],
    memory: {
      totalBytes: fallbackTotal,
      freeBytes: fallbackFree,
      availableBytes: fallbackFree,
      usedBytes: Math.max(0, fallbackTotal - fallbackFree),
      rssBytes: process.memoryUsage().rss,
    },
    cpu,
    openFds: null,
    source: "node-os",
  };
}

export function tailLogFiles(
  paths: readonly string[],
  ringBuffer: readonly string[],
  maxLines: number,
): LogLine[] {
  const limit = Math.max(1, Math.min(maxLines, 500));
  const collected: LogLine[] = [];

  for (const line of ringBuffer) {
    collected.push({ source: "pulse-agent", line });
  }

  for (const filePath of paths) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const lines = raw
        .split(/\r?\n/)
        .map((entry) => entry.trimEnd())
        .filter((entry) => entry.length > 0);
      const slice = lines.slice(-limit);
      for (const line of slice) {
        collected.push({ source: filePath, line });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      collected.push({
        source: filePath,
        line: `[unreadable] ${message}`,
      });
    }
  }

  return collected.slice(-limit);
}
