import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { colorPort, FrontDoor } from "../src/deploy/frontdoor.ts";

const servers: Array<{
  stop(closeActiveConnections?: boolean): Promise<void>;
}> = [];
const doors: FrontDoor[] = [];
const staticDirs: string[] = [];

afterEach(async () => {
  for (const door of doors.splice(0)) await door.closeAll();
  for (const server of servers.splice(0)) await server.stop(true);
  for (const dir of staticDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function staticDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-frontdoor-"));
  staticDirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
}

function upstream(port: number, label: string) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const url = new URL(request.url);
      return Response.json({
        label,
        method: request.method,
        path: url.pathname,
        query: url.searchParams.get("q"),
        body: request.method === "POST" ? await request.text() : null,
        forwardedHost: request.headers.get("x-forwarded-host"),
      });
    },
  });
  servers.push(server);
  return server;
}

describe("FrontDoor", () => {
  test("proxies to the active colour and flips without rebinding", async () => {
    upstream(27102, "blue");
    upstream(27103, "green");
    const door = new FrontDoor({ log: () => {} });
    doors.push(door);
    const entry = {
      appId: "app-1",
      appName: "api",
      environment: "production" as const,
      port: 27101,
      targetPort: 27102,
    };
    door.route(entry);
    expect(door.targetFor("app-1", "production")).toBe(27102);

    const first = await fetch("http://127.0.0.1:27101/hello?q=1");
    expect(await first.json()).toMatchObject({
      label: "blue",
      method: "GET",
      path: "/hello",
      query: "1",
      forwardedHost: "127.0.0.1:27101",
    });
    const posted = await fetch("http://127.0.0.1:27101/notes", {
      method: "POST",
      body: "note=one",
    });
    expect(await posted.json()).toMatchObject({
      label: "blue",
      method: "POST",
      body: "note=one",
    });

    door.route({ ...entry, targetPort: 27103 });
    expect(door.targetFor("app-1", "production")).toBe(27103);
    const flipped = await fetch("http://127.0.0.1:27101/");
    expect((await flipped.json()).label).toBe("green");

    await door.close("app-1", "production");
    expect(door.targetFor("app-1", "production")).toBeNull();
  });

  test("returns 502 when the active colour is down and derives colour ports", async () => {
    const door = new FrontDoor({ log: () => {} });
    doors.push(door);
    door.route({
      appId: "app-2",
      appName: "web",
      environment: "production",
      port: 27104,
      targetPort: 27105,
    });
    const down = await fetch("http://127.0.0.1:27104/");
    expect(down.status).toBe(502);
    expect(await down.text()).toContain("No active release");

    expect(colorPort(20000, "blue")).toBe(30000);
    expect(colorPort(20000, "green")).toBe(40000);
  });

  test("serves a static release directory with an index.html fallback", async () => {
    const first = staticDir({
      "index.html": "<!doctype html><title>first</title>",
      "assets/app.js": "console.log('first');",
    });
    const second = staticDir({
      "index.html": "<!doctype html><title>second</title>",
    });
    const door = new FrontDoor({ log: () => {} });
    doors.push(door);
    const entry = {
      appId: "app-3",
      appName: "site",
      environment: "production" as const,
      port: 27106,
      root: first,
    };
    door.routeStatic(entry);
    expect(door.staticRootFor("app-3", "production")).toBe(first);
    expect(door.targetFor("app-3", "production")).toBeNull();

    const index = await fetch("http://127.0.0.1:27106/");
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(await index.text()).toContain("first");
    const spa = await fetch("http://127.0.0.1:27106/some/route");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("first");
    const asset = await fetch("http://127.0.0.1:27106/assets/app.js");
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(await asset.text()).toBe("console.log('first');");
    expect(
      (await fetch("http://127.0.0.1:27106/assets/missing.js")).status,
    ).toBe(404);
    expect(
      (await fetch("http://127.0.0.1:27106/%2e%2e%2fsecret.txt")).status,
    ).toBe(404);
    expect(
      (await fetch("http://127.0.0.1:27106/", { method: "POST" })).status,
    ).toBe(405);

    door.routeStatic({ ...entry, root: second });
    expect(door.staticRootFor("app-3", "production")).toBe(second);
    expect(await (await fetch("http://127.0.0.1:27106/")).text()).toContain(
      "second",
    );

    await door.close("app-3", "production");
    expect(door.staticRootFor("app-3", "production")).toBeNull();
  });

  test("uses __spa-fallback.html for unmatched static routes when present", async () => {
    const root = staticDir({
      "index.html": "<!doctype html><title>home</title>",
      "__spa-fallback.html": "<!doctype html><title>spa fallback</title>",
      "blog/post/index.html": "<!doctype html><title>pre-rendered post</title>",
    });
    const door = new FrontDoor({ log: () => {} });
    doors.push(door);
    door.routeStatic({
      appId: "app-4",
      appName: "site",
      environment: "production",
      port: 27107,
      root,
    });
    expect(await (await fetch("http://127.0.0.1:27107/")).text()).toContain(
      "home",
    );
    expect(
      await (await fetch("http://127.0.0.1:27107/blog/post")).text(),
    ).toContain("pre-rendered post");
    expect(
      await (await fetch("http://127.0.0.1:27107/other/route")).text(),
    ).toContain("spa fallback");
    await door.close("app-4", "production");
  });
});
