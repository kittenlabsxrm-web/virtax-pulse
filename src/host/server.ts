import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { HostServiceRuntime, Machine } from "virtax";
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
import { ImdsTokenAuthority } from "./imds.js";
import {
  renderPrometheusMetrics,
  type GuestMetricSample,
  type MeterMetricSample,
} from "./prometheus.js";

export interface HostServerOptions {
  readonly tokenSecret?: string;
  readonly metricsToken?: string;
  readonly guestServiceName?: string;
  readonly allowTestCallerIpHeader?: boolean;
  readonly now?: () => number;
  readonly getMeterSamples?: () => readonly MeterMetricSample[];
  readonly trackedMachines?: () => readonly Machine[];
}

interface TrackedCaller {
  machineId: string;
  name: string;
  worker: string;
  ip: string;
}

export function normalizeIp(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return raw.trim().replace(/^::ffff:/, "");
}

function headerString(
  req: IncomingMessage,
  name: string,
): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res, status, JSON.stringify(body, null, 2), "application/json");
}

function readLocalIpv4(machine: Machine, fallbackIp: string): string {
  for (const dev of machine.devices) {
    if (dev.kind === "net") {
      return dev.ip;
    }
  }
  return fallbackIp;
}

const META_DATA_INDEX = [
  "instance-id",
  "hostname",
  "local-ipv4",
  "phase",
  "kind",
  "cpus",
  "memory-bytes",
  "worker",
  "tags",
  "labels",
  "identity/document",
  "identity/signature",
  "guest/snapshot",
  "guest/hooks",
  "guest/logs",
].join("\n");

export function createHostHttpServer(
  runtime: HostServiceRuntime,
  options: HostServerOptions = {},
): {
  server: Server;
  authority: ImdsTokenAuthority;
  getCounters: () => {
    requestsTotal: number;
    tokensIssuedTotal: number;
    authFailuresTotal: number;
    guestProxyErrorsTotal: number;
  };
  trackMachine: (machine: Machine, ip?: string) => void;
} {
  const guestServiceName = options.guestServiceName ?? PULSE_SERVICE_NAME;
  const allowTestHeader = options.allowTestCallerIpHeader === true;
  const now = options.now ?? (() => Date.now());
  const configObj =
    runtime.config && typeof runtime.config === "object" && !Array.isArray(runtime.config)
      ? (runtime.config as Record<string, unknown>)
      : {};
  const secretFromConfig =
    typeof configObj.tokenSecret === "string" ? configObj.tokenSecret : undefined;
  const metricsTokenFromConfig =
    typeof configObj.metricsToken === "string" ? configObj.metricsToken : undefined;
  const metricsToken =
    options.metricsToken ?? process.env.PULSE_METRICS_TOKEN ?? metricsTokenFromConfig;
  const authority = new ImdsTokenAuthority({
    secret: options.tokenSecret ?? process.env.PULSE_TOKEN_SECRET ?? secretFromConfig,
    now,
  });

  const seenCallers = new Map<string, TrackedCaller>();
  const counters = {
    requestsTotal: 0,
    tokensIssuedTotal: 0,
    authFailuresTotal: 0,
    guestProxyErrorsTotal: 0,
  };

  const trackMachine = (machine: Machine, ip?: string): void => {
    seenCallers.set(machine.id, {
      machineId: machine.id,
      name: machine.name ?? machine.id,
      worker: machine.on,
      ip: ip ?? readLocalIpv4(machine, ""),
    });
  };

  const resolveCallerIp = (req: IncomingMessage): string => {
    if (allowTestHeader) {
      const testIp = headerString(req, "x-virtax-test-caller-ip");
      if (testIp) {
        return normalizeIp(testIp);
      }
    }
    return normalizeIp(req.socket.remoteAddress);
  };

  const server = createServer(async (req, res) => {
    counters.requestsTotal += 1;
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://169.254.169.254");
    const pathname = parsedUrl.pathname;

    try {
      if (method === "GET" && pathname === "/pulse/healthz") {
        sendJson(res, 200, {
          status: "ok",
          trackedMachines: seenCallers.size,
          nowIso: new Date(now()).toISOString(),
        });
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        const callerIp = resolveCallerIp(req);
        const callerVm = await runtime.whoIs(callerIp);
        if (callerVm) {
          counters.authFailuresTotal += 1;
          sendText(
            res,
            403,
            "metrics endpoint is restricted to host-local scrapers\n",
          );
          return;
        }
        if (metricsToken) {
          const auth = headerString(req, "authorization");
          if (auth !== `Bearer ${metricsToken}`) {
            counters.authFailuresTotal += 1;
            sendText(res, 401, "unauthorized: invalid metrics bearer token\n");
            return;
          }
        }
        const externalMachines = options.trackedMachines?.() ?? [];
        for (const m of externalMachines) {
          trackMachine(m);
        }
        const guests: GuestMetricSample[] = [];
        for (const [trackedId, tracked] of [...seenCallers.entries()]) {
          if (tracked.ip) {
            const current = await runtime.whoIs(tracked.ip);
            if (!current || current.id !== tracked.machineId) {
              seenCallers.delete(trackedId);
              continue;
            }
          }
          try {
            const bytes = await runtime
              .service(tracked.machineId as Machine["id"], guestServiceName)
              .unary(METHOD_SNAPSHOT, encodeJson({}));
            const snapshot = decodeJson<GuestSnapshot>(bytes);
            guests.push({
              machineId: tracked.machineId,
              machineName: tracked.name,
              worker: tracked.worker,
              snapshot,
            });
          } catch {
            counters.guestProxyErrorsTotal += 1;
          }
        }
        const body = renderPrometheusMetrics({
          imds: { ...counters },
          guests,
          meter: options.getMeterSamples?.(),
        });
        sendText(
          res,
          200,
          body,
          "text/plain; version=0.0.4; charset=utf-8",
        );
        return;
      }

      if (method === "PUT" && pathname === "/latest/api/token") {
        const callerIp = resolveCallerIp(req);
        const ttlParsed = authority.parseTtlHeader(
          headerString(req, "x-aws-ec2-metadata-token-ttl-seconds"),
        );
        if (!ttlParsed.ok || ttlParsed.ttlSeconds === undefined) {
          sendText(res, 400, `${ttlParsed.error ?? "invalid ttl"}\n`);
          return;
        }
        const machine = await runtime.whoIs(callerIp);
        if (!machine) {
          counters.authFailuresTotal += 1;
          sendText(res, 403, "unknown caller address\n");
          return;
        }
        trackMachine(machine, callerIp);
        const { token } = authority.issue(
          machine.id,
          callerIp,
          ttlParsed.ttlSeconds,
        );
        counters.tokensIssuedTotal += 1;
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-aws-ec2-metadata-token-ttl-seconds": String(ttlParsed.ttlSeconds),
        });
        res.end(token);
        return;
      }

      if (
        method === "GET" &&
        (pathname === "/latest/meta-data" ||
          pathname === "/latest/meta-data/" ||
          pathname.startsWith("/latest/meta-data/"))
      ) {
        const callerIp = resolveCallerIp(req);
        const machine = await runtime.whoIs(callerIp);
        if (!machine) {
          counters.authFailuresTotal += 1;
          sendText(res, 403, "unknown caller address\n");
          return;
        }
        const token = headerString(req, "x-aws-ec2-metadata-token");
        const verified = authority.verify(token, machine.id, callerIp);
        if (!verified.ok) {
          counters.authFailuresTotal += 1;
          sendText(res, 401, `unauthorized: ${verified.reason}\n`);
          return;
        }
        trackMachine(machine, callerIp);

        const subPath = pathname
          .replace(/^\/latest\/meta-data\/?/, "")
          .replace(/\/+$/, "");

        if (subPath === "") {
          sendText(res, 200, `${META_DATA_INDEX}\n`);
          return;
        }
        if (subPath === "instance-id") {
          sendText(res, 200, machine.id);
          return;
        }
        if (subPath === "hostname") {
          sendText(res, 200, machine.name ?? machine.id);
          return;
        }
        if (subPath === "local-ipv4") {
          sendText(res, 200, readLocalIpv4(machine, callerIp));
          return;
        }
        if (subPath === "phase") {
          sendText(res, 200, machine.phase);
          return;
        }
        if (subPath === "kind") {
          sendText(res, 200, machine.kind);
          return;
        }
        if (subPath === "cpus") {
          sendText(res, 200, String(machine.cpus));
          return;
        }
        if (subPath === "memory-bytes") {
          sendText(res, 200, String(machine.memory));
          return;
        }
        if (subPath === "worker") {
          sendText(res, 200, machine.on);
          return;
        }
        if (subPath === "tags") {
          sendJson(res, 200, machine.tags ?? []);
          return;
        }
        if (subPath === "labels") {
          sendJson(res, 200, machine.labels ?? {});
          return;
        }
        if (subPath.startsWith("labels/")) {
          const key = decodeURIComponent(subPath.slice("labels/".length));
          const val = machine.labels?.[key];
          if (val === undefined) {
            sendText(res, 404, "label not found\n");
            return;
          }
          sendText(res, 200, val);
          return;
        }
        if (subPath === "identity/document") {
          const issuedAtIso = new Date(
            (verified.payload?.iat ?? Math.floor(now() / 1000)) * 1000,
          ).toISOString();
          const { document } = authority.buildIdentityDocument(
            machine,
            callerIp,
            issuedAtIso,
          );
          sendJson(res, 200, document);
          return;
        }
        if (subPath === "identity/signature") {
          const issuedAtIso = new Date(
            (verified.payload?.iat ?? Math.floor(now() / 1000)) * 1000,
          ).toISOString();
          const { signature } = authority.buildIdentityDocument(
            machine,
            callerIp,
            issuedAtIso,
          );
          sendText(res, 200, signature);
          return;
        }
        if (subPath === "guest/snapshot") {
          try {
            const bytes = await runtime
              .service(machine.id, guestServiceName)
              .unary(METHOD_SNAPSHOT, encodeJson({}));
            sendJson(res, 200, decodeJson<GuestSnapshot>(bytes));
          } catch (error) {
            counters.guestProxyErrorsTotal += 1;
            const msg = error instanceof Error ? error.message : String(error);
            sendText(res, 502, `guest snapshot failed: ${msg}\n`);
          }
          return;
        }
        if (subPath === "guest/hooks") {
          try {
            const bytes = await runtime
              .service(machine.id, guestServiceName)
              .unary(METHOD_HOOK_HISTORY, encodeJson({}));
            sendJson(res, 200, decodeJson<HookHistoryResponse>(bytes));
          } catch (error) {
            counters.guestProxyErrorsTotal += 1;
            const msg = error instanceof Error ? error.message : String(error);
            sendText(res, 502, `guest hooks failed: ${msg}\n`);
          }
          return;
        }
        if (subPath === "guest/logs") {
          try {
            const maxLinesParam = parsedUrl.searchParams.get("maxLines");
            const maxLines =
              maxLinesParam && /^\d+$/.test(maxLinesParam)
                ? Number(maxLinesParam)
                : undefined;
            const bytes = await runtime
              .service(machine.id, guestServiceName)
              .unary(
                METHOD_TAIL_LOGS,
                encodeJson(maxLines !== undefined ? { maxLines } : {}),
              );
            sendJson(res, 200, decodeJson<TailLogsResponse>(bytes));
          } catch (error) {
            counters.guestProxyErrorsTotal += 1;
            const msg = error instanceof Error ? error.message : String(error);
            sendText(res, 502, `guest logs failed: ${msg}\n`);
          }
          return;
        }

        sendText(res, 404, "metadata path not found\n");
        return;
      }

      sendText(res, 404, "not found\n");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      sendText(res, 500, `internal error: ${msg}\n`);
    }
  });

  return {
    server,
    authority,
    getCounters: () => ({ ...counters }),
    trackMachine,
  };
}
