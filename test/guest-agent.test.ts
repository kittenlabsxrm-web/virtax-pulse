import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { MachineId } from "virtax";
import { defaultKernelUuid, PulseGuestAgent } from "../src/guest/agent.js";
import {
  decodeJson,
  encodeJson,
  METHOD_HOOK_HISTORY,
  METHOD_QUIESCE,
  METHOD_SNAPSHOT,
  METHOD_TAIL_LOGS,
  type GuestSnapshot,
  type HookHistoryResponse,
  type QuiesceResponse,
  type TailLogsResponse,
} from "../src/protocol/types.js";

describe("PulseGuestAgent", () => {
  it("handles init, before-capture quiesce, after-start-from-point nonce rotation, and after-wake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "virtax-pulse-guest-"));
    const markerPath = join(dir, "checkpoint.json");
    const logPath = join(dir, "app.log");
    writeFileSync(logPath, "line-one\nline-two\nline-three\n", "utf8");

    let clock = 1_700_000_000_000;
    let uuidSeq = 0;
    const executedCommands: string[] = [];

    try {
      const agent = new PulseGuestAgent({
        now: () => clock,
        uuid: () => `uuid-${++uuidSeq}`,
        platform: "linux",
        runCommand: async (cmd) => {
          executedCommands.push(cmd);
          return { exitCode: 0, output: `ok:${cmd}` };
        },
      });

      await agent.init({
        machine: "mch_root" as MachineId,
        why: "started",
        config: {
          quiesceCommand: "pg_checkpoint",
          markerPath,
          logPaths: [logPath],
          tags: { tier: "agent" },
        },
      });

      const initialNonce = agent.currentBootNonce;
      agent.setEphemeralCache("token", "secret-pre-fork");
      assert.equal(agent.ephemeralCacheSize, 1);

      clock += 5_000;
      await agent.hook({ moment: "before-capture" });
      assert.deepEqual(executedCommands, ["sync", "pg_checkpoint"]);

      const markerAfterCapture = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
      assert.equal(markerAfterCapture.event, "quiesce");
      assert.equal(markerAfterCapture.reason, "before-capture");
      assert.equal(markerAfterCapture.synced, true);
      assert.equal(markerAfterCapture.commandRan, true);

      const forked = agent.cloneForFork("mch_clone_1");
      clock += 2_000;
      await forked.hook({ moment: "after-start-from-point" });
      assert.equal(forked.currentForkGeneration, 1);
      assert.notEqual(forked.currentBootNonce, initialNonce);
      assert.equal(forked.ephemeralCacheSize, 0);
      assert.equal(agent.currentForkGeneration, 0);
      assert.equal(agent.currentBootNonce, initialNonce);
      assert.equal(agent.ephemeralCacheSize, 1);

      clock += 10_000;
      await agent.hook({ moment: "after-wake" });
      const history = agent.hookHistory();
      const wakeEntry = history.entries[history.entries.length - 1];
      assert.equal(wakeEntry.kind, "after-wake");
      assert.equal(wakeEntry.details.hibernatedDurationMs, 12_000);

      // Verify RPC handlers serialize and deserialize cleanly.
      const methods = forked.methods();
      const snap = decodeJson<GuestSnapshot>(
        await methods[METHOD_SNAPSHOT](encodeJson({})),
      );
      assert.equal(snap.machineId, "mch_clone_1");
      assert.equal(snap.forkGeneration, 1);
      assert.equal(snap.tags.tier, "agent");

      const hookRes = decodeJson<HookHistoryResponse>(
        await methods[METHOD_HOOK_HISTORY](encodeJson({})),
      );
      assert.equal(hookRes.entries.length, 3);

      const quiesceRes = decodeJson<QuiesceResponse>(
        await methods[METHOD_QUIESCE](encodeJson({ reason: "rpc-test" })),
      );
      assert.equal(quiesceRes.ok, true);
      assert.equal(quiesceRes.commandExitCode, 0);

      const logsRes = decodeJson<TailLogsResponse>(
        await methods[METHOD_TAIL_LOGS](encodeJson({ maxLines: 20 })),
      );
      assert.ok(logsRes.lines.some((l) => l.line === "line-two"));
      assert.ok(logsRes.lines.some((l) => l.source === "pulse-agent"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates distinct UUIDv4 values via defaultKernelUuid without entropy caching", () => {
    const first = defaultKernelUuid(process.platform);
    const second = defaultKernelUuid(process.platform);
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    assert.match(first, uuidV4);
    assert.match(second, uuidV4);
    assert.notEqual(first, second);
  });

  it("throws on before-capture when quiesceCommand fails unless failOpenOnQuiesce is true", async () => {
    const failingAgent = new PulseGuestAgent({
      platform: "linux",
      runCommand: async (cmd) =>
        cmd === "sync"
          ? { exitCode: 0, output: "" }
          : { exitCode: 42, output: "db locked" },
    });
    await failingAgent.init({
      machine: "mch_quiesce_fail" as MachineId,
      why: "started",
      config: { quiesceCommand: "flush_db" },
    });
    await assert.rejects(
      () => failingAgent.hook({ moment: "before-capture" }),
      /before-capture quiesce failed/,
    );
    const recorded = failingAgent.hookHistory().entries.at(-1);
    assert.equal(recorded?.kind, "before-capture");
    assert.equal(recorded?.details.ok, false);
    assert.equal(recorded?.details.commandExitCode, 42);

    const failOpenAgent = new PulseGuestAgent({
      platform: "linux",
      runCommand: async (cmd) =>
        cmd === "sync"
          ? { exitCode: 0, output: "" }
          : { exitCode: 1, output: "soft warning" },
    });
    await failOpenAgent.init({
      machine: "mch_quiesce_open" as MachineId,
      why: "started",
      config: { quiesceCommand: "flush_db", failOpenOnQuiesce: true },
    });
    await failOpenAgent.hook({ moment: "before-capture" });
    assert.equal(failOpenAgent.hookHistory().entries.at(-1)?.details.ok, false);
  });
});
