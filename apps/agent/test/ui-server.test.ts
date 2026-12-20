import { describe, expect, test } from "bun:test";
import { startTestStation } from "./helpers.ts";

async function withServers(
  uiDev: boolean,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const station = await startTestStation({ config: { uiDev } });
  try {
    await run(station.managementBase);
  } finally {
    await station.close();
  }
}

describe("dashboard serving", () => {
  test("serves the dashboard, SPA fallback and API routes in production mode", async () => {
    await withServers(false, async (base) => {
      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type") ?? "").toContain("text/html");
      const html = await index.text();
      expect(html).toContain('id="root"');
      expect(html).not.toContain("data-bun-dev-server-script");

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
    });
  });

  test("serves the dashboard through Bun's dev server with HMR when uiDev is on", async () => {
    await withServers(true, async (base) => {
      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type") ?? "").toContain("text/html");
      const html = await index.text();
      expect(html).toContain('id="root"');
      expect(html).toContain("data-bun-dev-server-script");

      const scriptMatch = /src="([^"]+)"/.exec(html);
      if (!scriptMatch) throw new Error("Expected a dev script tag");
      const script = await fetch(`${base}${scriptMatch[1]}`);
      expect(script.status).toBe(200);
      expect(script.headers.get("content-type") ?? "").toContain("javascript");
      expect(await script.text()).toContain("injectIntoGlobalHook");

      const spaRoute = await fetch(`${base}/apps/hello`);
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain('id="root"');

      const health = await fetch(`${base}/api/v1/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    });
  });
});
