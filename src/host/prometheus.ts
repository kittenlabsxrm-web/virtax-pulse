import type { GuestSnapshot } from "../protocol/types.js";

export interface HostImdsCounters {
  readonly requestsTotal: number;
  readonly tokensIssuedTotal: number;
  readonly authFailuresTotal: number;
  readonly guestProxyErrorsTotal: number;
}

export interface GuestMetricSample {
  readonly machineId: string;
  readonly machineName: string;
  readonly worker: string;
  readonly snapshot: GuestSnapshot;
}

export interface MeterMetricSample {
  readonly machineId: string;
  readonly machineName: string;
  readonly vcpuSeconds: number;
  readonly memoryGibSeconds: number;
  readonly phaseSeconds: Readonly<Record<string, number>>;
}

function escapeLabelValue(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll('"', '\\"');
}

function formatLabels(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return "";
  }
  const inner = entries
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",");
  return `{${inner}}`;
}

function pushMetric(
  lines: string[],
  name: string,
  help: string,
  type: "counter" | "gauge",
  samples: readonly { labels?: Readonly<Record<string, string>>; value: number }[],
): void {
  if (samples.length === 0) {
    return;
  }
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} ${type}`);
  for (const sample of samples) {
    const labelStr = sample.labels ? formatLabels(sample.labels) : "";
    lines.push(`${name}${labelStr} ${sample.value}`);
  }
}

export function renderPrometheusMetrics(input: {
  imds: HostImdsCounters;
  guests: readonly GuestMetricSample[];
  meter?: readonly MeterMetricSample[];
}): string {
  const lines: string[] = [];

  pushMetric(
    lines,
    "virtax_pulse_imds_requests_total",
    "Total IMDSv2 HTTP requests received by virtax-pulse host service.",
    "counter",
    [{ value: input.imds.requestsTotal }],
  );
  pushMetric(
    lines,
    "virtax_pulse_imds_tokens_issued_total",
    "Total IMDSv2 session tokens issued to verified microVMs.",
    "counter",
    [{ value: input.imds.tokensIssuedTotal }],
  );
  pushMetric(
    lines,
    "virtax_pulse_imds_auth_failures_total",
    "Total IMDSv2 authentication or identity-binding failures.",
    "counter",
    [{ value: input.imds.authFailuresTotal }],
  );
  pushMetric(
    lines,
    "virtax_pulse_guest_proxy_errors_total",
    "Total errors encountered while querying guest pulse agents.",
    "counter",
    [{ value: input.imds.guestProxyErrorsTotal }],
  );

  const memUsed: { labels: Record<string, string>; value: number }[] = [];
  const memAvail: { labels: Record<string, string>; value: number }[] = [];
  const load1m: { labels: Record<string, string>; value: number }[] = [];
  const uptime: { labels: Record<string, string>; value: number }[] = [];
  const openFds: { labels: Record<string, string>; value: number }[] = [];
  const forkGen: { labels: Record<string, string>; value: number }[] = [];
  const hooksTotal: { labels: Record<string, string>; value: number }[] = [];

  for (const g of input.guests) {
    const labels = {
      machine_id: g.machineId,
      machine_name: g.machineName,
      worker: g.worker,
    };
    memUsed.push({ labels, value: g.snapshot.memory.usedBytes });
    memAvail.push({ labels, value: g.snapshot.memory.availableBytes });
    load1m.push({ labels, value: g.snapshot.loadAvg[0] });
    uptime.push({ labels, value: g.snapshot.uptimeSec });
    if (g.snapshot.openFds !== null) {
      openFds.push({ labels, value: g.snapshot.openFds });
    }
    forkGen.push({ labels, value: g.snapshot.forkGeneration });
    hooksTotal.push({ labels, value: g.snapshot.hookCount });
  }

  pushMetric(
    lines,
    "virtax_guest_memory_used_bytes",
    "Guest memory currently in use in bytes.",
    "gauge",
    memUsed,
  );
  pushMetric(
    lines,
    "virtax_guest_memory_available_bytes",
    "Guest memory available in bytes.",
    "gauge",
    memAvail,
  );
  pushMetric(
    lines,
    "virtax_guest_load_1m",
    "Guest 1-minute load average.",
    "gauge",
    load1m,
  );
  pushMetric(
    lines,
    "virtax_guest_uptime_seconds",
    "Guest uptime reported by procfs or OS runtime.",
    "gauge",
    uptime,
  );
  pushMetric(
    lines,
    "virtax_guest_open_fds",
    "Open file descriptors of the guest pulse agent process.",
    "gauge",
    openFds,
  );
  pushMetric(
    lines,
    "virtax_guest_fork_generation",
    "Number of times this guest has rotated identity after start-from-point.",
    "gauge",
    forkGen,
  );
  pushMetric(
    lines,
    "virtax_guest_hooks_total",
    "Total lifecycle hooks recorded inside the guest agent.",
    "counter",
    hooksTotal,
  );

  if (input.meter && input.meter.length > 0) {
    const vcpu: { labels: Record<string, string>; value: number }[] = [];
    const memGib: { labels: Record<string, string>; value: number }[] = [];
    const phaseSec: { labels: Record<string, string>; value: number }[] = [];
    for (const m of input.meter) {
      const base = {
        machine_id: m.machineId,
        machine_name: m.machineName,
      };
      vcpu.push({ labels: base, value: Number(m.vcpuSeconds.toFixed(6)) });
      memGib.push({ labels: base, value: Number(m.memoryGibSeconds.toFixed(6)) });
      for (const [phase, sec] of Object.entries(m.phaseSeconds)) {
        phaseSec.push({
          labels: { ...base, phase },
          value: Number(sec.toFixed(6)),
        });
      }
    }
    pushMetric(
      lines,
      "virtax_meter_vcpu_seconds_total",
      "Cumulative active vCPU-seconds accrued per machine.",
      "counter",
      vcpu,
    );
    pushMetric(
      lines,
      "virtax_meter_memory_gib_seconds_total",
      "Cumulative active memory GiB-seconds accrued per machine.",
      "counter",
      memGib,
    );
    pushMetric(
      lines,
      "virtax_meter_phase_seconds_total",
      "Cumulative seconds spent in each machine phase.",
      "counter",
      phaseSec,
    );
  }

  return `${lines.join("\n")}\n`;
}
