import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalCloudflared } from "../src/integrations/cloudflared.ts";
import { waitFor } from "./helpers.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalCloudflared", () => {
  test("starts, reports running, captures errors and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-cloudflared-"));
    dirs.push(dir);
    const script = join(dir, "cloudflared");
    writeFileSync(script, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    chmodSync(script, 0o755);

    const logs: string[] = [];
    const runner = new LocalCloudflared({
      path: script,
      log: (line) => logs.push(line),
    });
    try {
      runner.start("test-token");
      expect(runner.running).toBe(true);
      expect(runner.error).toBeNull();
      await runner.stop();
      expect(runner.running).toBe(false);
    } finally {
      await runner.stop();
    }

    const missing = new LocalCloudflared({
      path: join(dir, "does-not-exist"),
      log: (line) => logs.push(line),
    });
    missing.start("test-token");
    await waitFor(() => !missing.running);
    expect(missing.error).not.toBeNull();
  });
});
