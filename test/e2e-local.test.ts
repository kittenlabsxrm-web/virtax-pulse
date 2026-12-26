import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

describe("CLI demo-local E2E", () => {
  it("runs the full local E2E demo and exits 0 with verified output", async () => {
    const cliPath = join(process.cwd(), "dist", "src", "cli", "index.js");
    const { stdout } = await execFileAsync(process.execPath, [cliPath, "demo-local"], {
      timeout: 30_000,
    });
    assert.match(stdout, /IMDSv2 Verified Identity Document/);
    assert.match(stdout, /Cross-IP IMDSv2 replay check: HTTP 403/);
    assert.match(stdout, /Forked 3 branches from pnt_/);
    assert.match(stdout, /Hibernate\/wake cycle on mch_/);
    assert.match(stdout, /Metering Ledger:/);
    assert.match(stdout, /virtax_pulse_imds_tokens_issued_total 1/);
  });
});
