import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db.ts";
import { createCore, createServers } from "../src/server.ts";

describe("dashboard static serving", () => {
  test("serves the UI and SPA fallback, and leaves API routes alone", async () => {
    const uiDir = mkdtempSync(join(tmpdir(), "bunstation-ui-"));
    mkdirSync(join(uiDir, "assets"), { recursive: true });
    writeFileSync(
      join(uiDir, "index.html"),
      '<!doctype html><div id="root">station</div>',
    );
    writeFileSync(join(uiDir, "assets", "app-abc.js"), "console.log('ui');");

    const db = openDatabase(":memory:");
    const core = createCore(db, () => ({
      async run() {
        return { releaseId: null };
      },
    }));
    const servers = createServers(
      {
        hostname: "127.0.0.1",
        managementPort: 0,
        publicPort: 0,
        dataDir: ":memory:",
        dbPath: ":memory:",
        uiDir,
      },
      core,
    );
    const base = `http://127.0.0.1:${servers.management.port}`;

    try {
      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type") ?? "").toContain("text/html");
      expect(await index.text()).toContain("station");

      const asset = await fetch(`${base}/assets/app-abc.js`);
      expect(asset.status).toBe(200);
      expect(await asset.text()).toBe("console.log('ui');");

      const spaRoute = await fetch(`${base}/apps/hello`);
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain("station");

      const health = await fetch(`${base}/api/v1/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      const missingApi = await fetch(`${base}/api/v1/nope`);
      expect(missingApi.status).toBe(404);
      expect(
        ((await missingApi.json()) as { error: { code: string } }).error.code,
      ).toBe("NOT_FOUND");
    } finally {
      await servers.stop();
      db.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  test("serves the embedded UI when no static override is set", async () => {
    const db = openDatabase(":memory:");
    const core = createCore(db, () => ({
      async run() {
        return { releaseId: null };
      },
    }));
    const servers = createServers(
      {
        hostname: "127.0.0.1",
        managementPort: 0,
        publicPort: 0,
        dataDir: ":memory:",
        dbPath: ":memory:",
      },
      core,
    );
    const base = `http://127.0.0.1:${servers.management.port}`;

    try {
      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type") ?? "").toContain("text/html");
      expect(await index.text()).toContain('id="root"');

      const spaRoute = await fetch(`${base}/apps/hello`);
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain('id="root"');

      const health = await fetch(`${base}/api/v1/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      const missingApi = await fetch(`${base}/api/v1/nope`);
      expect(missingApi.status).toBe(404);
      expect(
        ((await missingApi.json()) as { error: { code: string } }).error.code,
      ).toBe("NOT_FOUND");
    } finally {
      await servers.stop();
      db.close();
    }
  });
});
