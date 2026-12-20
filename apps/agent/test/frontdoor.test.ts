import { afterEach, describe, expect, test } from "bun:test";
import { colorPort, FrontDoor } from "../src/deploy/frontdoor.ts";

const servers: Array<{
  stop(closeActiveConnections?: boolean): Promise<void>;
}> = [];
const doors: FrontDoor[] = [];

afterEach(async () => {
  for (const door of doors.splice(0)) await door.closeAll();
  for (const server of servers.splice(0)) await server.stop(true);
});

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
    expect(await first.json()).toEqual({
      label: "blue",
      method: "GET",
      path: "/hello",
      query: "1",
      body: null,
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
});
