import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Machine } from "virtax";
import type { InstanceIdentityDocument } from "../protocol/types.js";

export const MIN_TOKEN_TTL_SECONDS = 1;
export const MAX_TOKEN_TTL_SECONDS = 21_600;
export const DEFAULT_TOKEN_TTL_SECONDS = 21_600;

export interface ImdsTokenPayload {
  readonly mid: string;
  readonly ip: string;
  readonly iat: number;
  readonly exp: number;
}

export interface VerifyTokenResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly payload?: ImdsTokenPayload;
}

export interface ImdsTokenAuthorityOptions {
  readonly secret?: string;
  readonly now?: () => number;
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

export class ImdsTokenAuthority {
  private readonly secret: Buffer;
  private readonly now: () => number;

  constructor(options: ImdsTokenAuthorityOptions = {}) {
    this.secret = options.secret
      ? Buffer.from(options.secret, "utf8")
      : randomBytes(32);
    this.now = options.now ?? (() => Date.now());
  }

  private sign(body: string): Buffer {
    return createHmac("sha256", this.secret).update(body, "utf8").digest();
  }

  parseTtlHeader(headerValue: string | undefined): {
    ok: boolean;
    ttlSeconds?: number;
    error?: string;
  } {
    if (headerValue === undefined || headerValue.trim() === "") {
      return { ok: true, ttlSeconds: DEFAULT_TOKEN_TTL_SECONDS };
    }
    if (!/^\d+$/.test(headerValue.trim())) {
      return {
        ok: false,
        error: "X-aws-ec2-metadata-token-ttl-seconds must be an integer",
      };
    }
    const ttl = Number(headerValue.trim());
    if (ttl < MIN_TOKEN_TTL_SECONDS || ttl > MAX_TOKEN_TTL_SECONDS) {
      return {
        ok: false,
        error: `TTL must be between ${MIN_TOKEN_TTL_SECONDS} and ${MAX_TOKEN_TTL_SECONDS} seconds`,
      };
    }
    return { ok: true, ttlSeconds: ttl };
  }

  issue(machineId: string, callerIp: string, ttlSeconds: number): {
    token: string;
    payload: ImdsTokenPayload;
  } {
    if (ttlSeconds < MIN_TOKEN_TTL_SECONDS || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
      throw new Error(
        `TTL must be between ${MIN_TOKEN_TTL_SECONDS} and ${MAX_TOKEN_TTL_SECONDS} seconds`,
      );
    }
    const iat = Math.floor(this.now() / 1000);
    const payload: ImdsTokenPayload = {
      mid: machineId,
      ip: callerIp,
      iat,
      exp: iat + ttlSeconds,
    };
    const encodedPayload = b64urlEncode(JSON.stringify(payload));
    const sig = b64urlEncode(this.sign(encodedPayload));
    return {
      token: `${encodedPayload}.${sig}`,
      payload,
    };
  }

  verify(
    token: string | undefined,
    expectedMachineId: string,
    expectedIp: string,
  ): VerifyTokenResult {
    if (!token || token.trim() === "") {
      return { ok: false, reason: "missing token" };
    }
    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) !== -1) {
      return { ok: false, reason: "malformed token" };
    }
    const encodedPayload = token.slice(0, dot);
    const providedSigStr = token.slice(dot + 1);
    const expectedSig = this.sign(encodedPayload);
    const providedSig = b64urlDecode(providedSigStr);
    if (
      providedSig.byteLength !== expectedSig.byteLength ||
      !timingSafeEqual(providedSig, expectedSig)
    ) {
      return { ok: false, reason: "invalid signature" };
    }

    let payload: ImdsTokenPayload;
    try {
      payload = JSON.parse(
        b64urlDecode(encodedPayload).toString("utf8"),
      ) as ImdsTokenPayload;
    } catch {
      return { ok: false, reason: "unreadable payload" };
    }

    if (
      typeof payload.mid !== "string" ||
      typeof payload.ip !== "string" ||
      typeof payload.exp !== "number" ||
      typeof payload.iat !== "number"
    ) {
      return { ok: false, reason: "incomplete payload" };
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (nowSec >= payload.exp) {
      return { ok: false, reason: "token expired" };
    }
    if (payload.ip !== expectedIp) {
      return { ok: false, reason: "caller IP mismatch" };
    }
    if (payload.mid !== expectedMachineId) {
      return { ok: false, reason: "machine ID mismatch" };
    }
    return { ok: true, payload };
  }

  buildIdentityDocument(
    machine: Machine,
    callerIp: string,
    issuedAtIso?: string,
  ): { document: InstanceIdentityDocument; signature: string } {
    const document: InstanceIdentityDocument = {
      machineId: machine.id,
      name: machine.name ?? machine.id,
      kind: machine.kind,
      phase: machine.phase,
      worker: machine.on,
      cpus: machine.cpus,
      memoryBytes: machine.memory,
      localIpv4: callerIp,
      labels: machine.labels ?? {},
      tags: machine.tags ?? [],
      issuedAt: issuedAtIso ?? new Date(this.now()).toISOString(),
    };
    const canonical = JSON.stringify(document);
    const signature = b64urlEncode(this.sign(canonical));
    return { document, signature };
  }

  verifyIdentityDocument(
    document: InstanceIdentityDocument,
    signature: string,
  ): boolean {
    if (!signature || signature.trim() === "") {
      return false;
    }
    const expectedSig = this.sign(JSON.stringify(document));
    const providedSig = b64urlDecode(signature.trim());
    return (
      providedSig.byteLength === expectedSig.byteLength &&
      timingSafeEqual(providedSig, expectedSig)
    );
  }
}
