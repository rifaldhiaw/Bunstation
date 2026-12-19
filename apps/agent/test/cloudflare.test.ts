import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/apps.ts";
import { CloudflareService } from "../src/cloudflare.ts";
import { openDatabase } from "../src/db.ts";
import { SecretBox } from "../src/secrets.ts";

interface FakeDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
}

interface FakeTunnel {
  id: string;
  name: string;
  token: string;
}

class FakeCloudflare {
  readonly zones = [
    {
      id: "zone-1",
      name: "example.com",
      account: { id: "acct-1" },
    },
  ];
  readonly tunnels: FakeTunnel[] = [];
  readonly records: FakeDnsRecord[] = [];
  ingress: Array<{
    hostname?: string;
    service: string;
    originRequest?: Record<string, unknown>;
  }> = [];
  private nextRecord = 1;
  private nextTunnel = 1;

  seedRecord(record: Omit<FakeDnsRecord, "id">): void {
    this.records.push({ ...record, id: `seed-${this.nextRecord++}` });
  }

  recordsFor(name: string): FakeDnsRecord[] {
    return this.records.filter(
      (record) => record.name.toLowerCase() === name.toLowerCase(),
    );
  }

  readonly fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? new URL(input)
        : input instanceof URL
          ? input
          : new URL(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");

    if (auth !== "Bearer good-token") {
      return this.error(403, "Invalid API Token");
    }

    const bodyText = typeof init?.body === "string" ? init.body : "";
    const body =
      bodyText === "" ? {} : (JSON.parse(bodyText) as Record<string, unknown>);
    const path = url.pathname;

    if (method === "GET" && path === "/user/tokens/verify") {
      return this.respond({ status: "active" });
    }

    if (method === "GET" && path === "/zones") {
      const name = url.searchParams.get("name")?.toLowerCase();
      return this.respond(
        this.zones.filter((zone) => !name || zone.name === name),
      );
    }

    if (path === "/accounts/acct-1/cfd_tunnel") {
      if (method === "POST") {
        const number = this.nextTunnel++;
        const tunnel: FakeTunnel = {
          id: `tunnel-${number}`,
          name: String(body.name ?? ""),
          token: `tunnel-token-${number}`,
        };
        this.tunnels.push(tunnel);
        return this.respond(tunnel);
      }
      if (method === "GET") {
        const name = url.searchParams.get("name");
        return this.respond(
          this.tunnels
            .filter((tunnel) => !name || tunnel.name === name)
            .map((tunnel) => ({ id: tunnel.id, name: tunnel.name })),
        );
      }
    }

    const tunnelMatch = /^\/accounts\/acct-1\/cfd_tunnel\/([^/]+)\/(.+)$/.exec(
      path,
    );
    if (tunnelMatch) {
      const tunnelId = tunnelMatch[1]!;
      const rest = tunnelMatch[2]!;
      const tunnel = this.tunnels.find((item) => item.id === tunnelId);
      if (!tunnel) return this.error(404, "Tunnel not found");
      if (method === "GET" && rest === "token") {
        return this.respond(tunnel.token);
      }
      if (method === "PUT" && rest === "configurations") {
        const config = (body.config ?? {}) as {
          ingress?: Array<{
            hostname?: string;
            service: string;
            originRequest?: Record<string, unknown>;
          }>;
        };
        this.ingress = config.ingress ?? [];
        return this.respond({ ingress: this.ingress });
      }
    }

    if (path === "/zones/zone-1/dns_records") {
      if (method === "GET") {
        const name = url.searchParams.get("name");
        return this.respond(
          this.records.filter(
            (record) =>
              !name || record.name.toLowerCase() === name.toLowerCase(),
          ),
        );
      }
      if (method === "POST") {
        const record: FakeDnsRecord = {
          id: `record-${this.nextRecord++}`,
          type: String(body.type ?? "CNAME"),
          name: String(body.name ?? ""),
          content: String(body.content ?? ""),
          proxied: body.proxied === true,
        };
        this.records.push(record);
        return this.respond(record);
      }
    }

    const recordMatch = /^\/zones\/zone-1\/dns_records\/([^/]+)$/.exec(path);
    if (recordMatch) {
      const id = recordMatch[1]!;
      const record = this.records.find((item) => item.id === id);
      if (!record) return this.error(404, "Record not found");
      if (method === "PATCH") {
        if (typeof body.proxied === "boolean") {
          record.proxied = body.proxied;
        }
        return this.respond(record);
      }
      if (method === "DELETE") {
        this.records.splice(this.records.indexOf(record), 1);
        return this.respond({ id });
      }
    }

    return this.error(
      404,
      `Unhandled fake Cloudflare request: ${method} ${path}`,
    );
  };

  respond(result: unknown, status = 200): Response {
    return new Response(JSON.stringify({ success: true, errors: [], result }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  error(status: number, message: string): Response {
    return new Response(
      JSON.stringify({
        success: false,
        errors: [{ message }],
        result: null,
      }),
      { status, headers: { "content-type": "application/json" } },
    );
  }
}

interface Harness {
  db: Database;
  apps: AppService;
  box: SecretBox;
  fake: FakeCloudflare;
  service: CloudflareService;
  dir: string;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.service.stop();
    harness.db.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-cf-test-"));
  const script = join(dir, "cloudflared");
  writeFileSync(script, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  chmodSync(script, 0o755);

  const db = openDatabase(":memory:");
  const apps = new AppService(db);
  const box = SecretBox.ephemeral();
  const fake = new FakeCloudflare();
  const service = new CloudflareService(db, box, apps, {
    fetch: fake.fetch,
    baseUrl: "https://cf.test",
    cloudflaredPath: script,
    log: () => {},
  });
  const harness = { db, apps, box, fake, service, dir };
  harnesses.push(harness);
  return harness;
}

describe("CloudflareService", () => {
  test("connects, creates ingress and DNS, and removes hostnames on app delete", async () => {
    const { db, apps, box, fake, service, dir } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });

    const connected = await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    expect(connected.connected).toBe(true);
    expect(connected.mode).toBe("api");
    expect(connected.zoneName).toBe("example.com");
    expect(connected.tunnelId).toBe("tunnel-1");
    expect(connected.tunnelName).toBe("bunstation-example.com");
    expect(connected.cloudflaredRunning).toBe(true);
    expect(connected.cloudflaredError).toBeNull();
    expect(connected.lastSyncError).toBeNull();
    expect(connected.lastSyncAt).not.toBeNull();

    expect(connected.hostnames).toEqual([
      {
        appId: api.id,
        appName: "api",
        environment: "staging",
        hostname: "api-staging.example.com",
        url: "https://api-staging.example.com",
        target: "127.0.0.1:20000",
      },
      {
        appId: api.id,
        appName: "api",
        environment: "production",
        hostname: "api.example.com",
        url: "https://api.example.com",
        target: "127.0.0.1:20001",
      },
    ]);

    expect(fake.ingress).toEqual([
      {
        hostname: "api-staging.example.com",
        service: "http://127.0.0.1:20000",
        originRequest: {},
      },
      {
        hostname: "api.example.com",
        service: "http://127.0.0.1:20001",
        originRequest: {},
      },
      {
        hostname: "hooks.example.com",
        service: "http://127.0.0.1:7778",
        originRequest: {},
      },
      { service: "http_status:404" },
    ]);
    expect(fake.records).toHaveLength(3);
    expect(fake.records[0]).toMatchObject({
      type: "CNAME",
      name: "api-staging.example.com",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    expect(fake.recordsFor("hooks.example.com")[0]).toMatchObject({
      type: "CNAME",
      name: "hooks.example.com",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });

    const row = db
      .query(
        "SELECT api_token_encrypted, tunnel_token_encrypted FROM cloudflare WHERE id = 1",
      )
      .get() as {
      api_token_encrypted: string;
      tunnel_token_encrypted: string;
    };
    expect(row.api_token_encrypted).not.toContain("good-token");
    expect(box.decrypt(row.api_token_encrypted)).toBe("good-token");
    expect(box.decrypt(row.tunnel_token_encrypted)).toBe("tunnel-token-1");

    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    await service.trySync();
    const withWeb = service.status();
    expect(withWeb.lastSyncError).toBeNull();
    expect(withWeb.hostnames.map((item) => item.hostname)).toContain(
      "web.example.com",
    );
    expect(fake.ingress.map((rule) => rule.hostname).filter(Boolean)).toEqual([
      "api-staging.example.com",
      "api.example.com",
      "web-staging.example.com",
      "web.example.com",
      "hooks.example.com",
    ]);

    apps.delete(web.id);
    await service.afterAppDeleted(web);
    expect(fake.recordsFor("web.example.com")).toHaveLength(0);
    expect(fake.recordsFor("web-staging.example.com")).toHaveLength(0);
    expect(fake.ingress.map((rule) => rule.hostname).filter(Boolean)).toEqual([
      "api-staging.example.com",
      "api.example.com",
      "hooks.example.com",
    ]);
    expect(service.status().hostnames).toHaveLength(2);

    const disconnected = await service.disconnect();
    expect(disconnected.connected).toBe(false);
    expect(disconnected.hostnames).toEqual([]);
    expect(disconnected.cloudflaredRunning).toBe(false);
    expect(
      db.query("SELECT COUNT(*) AS count FROM cloudflare").get() as {
        count: number;
      },
    ).toEqual({ count: 0 });
    rmSync(dir, { recursive: true, force: true });
  });

  test("stores DNS conflicts as a sync error and rejects a bad token", async () => {
    const { apps, fake, service } = createHarness();
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    fake.seedRecord({
      type: "A",
      name: "api.example.com",
      content: "203.0.113.10",
      proxied: true,
    });

    const connected = await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    expect(connected.connected).toBe(true);
    expect(connected.lastSyncError).toContain(
      "DNS record for api.example.com already exists",
    );

    const sync = await service.status();
    expect(sync.lastSyncError).toContain("already exists");

    fake.records.splice(0, fake.records.length);
    await service.trySync();
    expect(service.status().lastSyncError).toBeNull();
    expect(fake.recordsFor("hooks.example.com")).toHaveLength(1);

    const fresh = createHarness();
    await expect(
      fresh.service.connect({
        apiToken: "bad-token",
        zoneName: "example.com",
      }),
    ).rejects.toThrow("Invalid API Token");
  });

  test("connects in tunnel token mode without calling the Cloudflare API", async () => {
    const { db, apps, box, fake, service } = createHarness();
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });

    const connected = await service.connect({
      mode: "token",
      tunnelToken: "my-tunnel-token",
    });
    expect(connected.connected).toBe(true);
    expect(connected.mode).toBe("token");
    expect(connected.zoneName).toBeNull();
    expect(connected.zoneId).toBeNull();
    expect(connected.accountId).toBeNull();
    expect(connected.tunnelId).toBeNull();
    expect(connected.tunnelName).toBeNull();
    expect(connected.hostnames).toEqual([]);
    expect(connected.cloudflaredRunning).toBe(true);
    expect(connected.lastSyncError).toBeNull();
    expect(connected.lastSyncAt).not.toBeNull();
    expect(fake.records).toHaveLength(0);
    expect(fake.tunnels).toHaveLength(0);
    expect(fake.ingress).toHaveLength(0);

    const row = db
      .query(
        "SELECT mode, zone_name, tunnel_token_encrypted, api_token_encrypted FROM cloudflare WHERE id = 1",
      )
      .get() as {
      mode: string;
      zone_name: string;
      tunnel_token_encrypted: string;
      api_token_encrypted: string;
    };
    expect(row.mode).toBe("token");
    expect(row.zone_name).toBe("");
    expect(row.tunnel_token_encrypted).not.toContain("my-tunnel-token");
    expect(box.decrypt(row.tunnel_token_encrypted)).toBe("my-tunnel-token");

    await service.sync();
    expect(service.status().lastSyncError).toBeNull();
    expect(fake.tunnels).toHaveLength(0);

    const disconnected = await service.disconnect();
    expect(disconnected.connected).toBe(false);
    expect(disconnected.mode).toBeNull();
    expect(disconnected.cloudflaredRunning).toBe(false);

    await expect(
      service.connect({ mode: "token", tunnelToken: "   " }),
    ).rejects.toMatchObject({ code: "INVALID_TUNNEL_TOKEN", status: 400 });
    await expect(
      service.connect({ mode: "weird", tunnelToken: "my-tunnel-token" }),
    ).rejects.toMatchObject({ code: "INVALID_CLOUDFLARE_MODE", status: 400 });
  });

  test("shutdown leaves an injected cloudflared runner alone and stop stops it", async () => {
    const db = openDatabase(":memory:");
    const apps = new AppService(db);
    const fake = new FakeCloudflare();
    const calls: string[] = [];
    const runner = {
      running: true,
      error: null,
      start: (token: string) => {
        calls.push(`start:${token}`);
      },
      stop: async () => {
        calls.push("stop");
      },
      shutdown: async () => {
        calls.push("shutdown");
      },
    };
    const service = new CloudflareService(db, SecretBox.ephemeral(), apps, {
      fetch: fake.fetch,
      baseUrl: "https://cf.test",
      cloudflared: runner,
      log: () => {},
    });
    try {
      await service.connect({
        apiToken: "good-token",
        zoneName: "example.com",
      });
      await service.shutdown();
      expect(calls.filter((call) => call === "shutdown")).toHaveLength(1);
      expect(calls).not.toContain("stop");
      await service.stop();
      expect(calls).toContain("stop");
    } finally {
      db.close();
    }
  });
});
