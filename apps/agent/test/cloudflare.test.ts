import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { CloudflareService } from "../src/integrations/cloudflare.ts";
import { openDatabase } from "../src/lib/db.ts";
import { SecretBox } from "../src/lib/secrets.ts";

interface FakeDnsRecord {
  id: string;
  zoneId: string;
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
    {
      id: "zone-2",
      name: "other.org",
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

  seedRecord(
    record: Omit<FakeDnsRecord, "id" | "zoneId"> & { zoneId?: string },
  ): void {
    this.records.push({
      ...record,
      zoneId: record.zoneId ?? "zone-1",
      id: `seed-${this.nextRecord++}`,
    });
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

    const recordsMatch = /^\/zones\/([^/]+)\/dns_records$/.exec(path);
    if (recordsMatch) {
      const zoneId = recordsMatch[1]!;
      const zone = this.zones.find((item) => item.id === zoneId);
      if (!zone) return this.error(404, "Zone not found");
      if (method === "GET") {
        const name = url.searchParams.get("name");
        return this.respond(
          this.records.filter(
            (record) =>
              record.zoneId === zoneId &&
              (!name || record.name.toLowerCase() === name.toLowerCase()),
          ),
        );
      }
      if (method === "POST") {
        const record: FakeDnsRecord = {
          id: `record-${this.nextRecord++}`,
          zoneId,
          type: String(body.type ?? "CNAME"),
          name: String(body.name ?? ""),
          content: String(body.content ?? ""),
          proxied: body.proxied === true,
        };
        this.records.push(record);
        return this.respond(record);
      }
    }

    const recordMatch = /^\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(path);
    if (recordMatch) {
      const zoneId = recordMatch[1]!;
      const id = recordMatch[2]!;
      const record = this.records.find(
        (item) => item.id === id && item.zoneId === zoneId,
      );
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

  test("adds and removes custom domains in any zone on the account", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });

    const production = api.environments.find(
      (environment) => environment.name === "production",
    )!;
    const domain = await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "production",
      hostname: "API.Other.org.",
    });
    expect(domain).toMatchObject({
      appId: api.id,
      appName: "api",
      environment: "production",
      hostname: "api.other.org",
      url: "https://api.other.org",
      zoneName: "other.org",
    });
    expect(service.listCustomDomains(api.id)).toEqual([domain]);
    expect(fake.recordsFor("api.other.org")).toHaveLength(1);
    expect(fake.recordsFor("api.other.org")[0]).toMatchObject({
      zoneId: "zone-2",
      type: "CNAME",
      name: "api.other.org",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    expect(
      fake.ingress.find((rule) => rule.hostname === "api.other.org"),
    ).toEqual({
      hostname: "api.other.org",
      service: `http://127.0.0.1:${production.port}`,
      originRequest: {},
    });
    expect(service.status().hostnames.map((item) => item.hostname)).toContain(
      "api.other.org",
    );
    expect(service.status().lastSyncError).toBeNull();

    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_DOMAIN_EXISTS", status: 409 });
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "api.example.com",
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_DOMAIN_EXISTS", status: 409 });
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "hooks.example.com",
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_DOMAIN_EXISTS", status: 409 });
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "not a hostname",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CUSTOM_DOMAIN", status: 400 });
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "app.missing.dev",
      }),
    ).rejects.toMatchObject({
      code: "CUSTOM_DOMAIN_ZONE_NOT_FOUND",
      status: 400,
    });

    fake.seedRecord({
      zoneId: "zone-2",
      type: "A",
      name: "conflict.other.org",
      content: "203.0.113.10",
      proxied: true,
    });
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "conflict.other.org",
      }),
    ).rejects.toMatchObject({
      code: "DNS_RECORD_CONFLICT",
      status: 409,
      message:
        "DNS record for conflict.other.org already exists (A to 203.0.113.10). Remove that record in Cloudflare first.",
    });
    expect(service.listCustomDomains(api.id)).toEqual([domain]);
    expect(
      service.status().hostnames.map((item) => item.hostname),
    ).not.toContain("conflict.other.org");
    expect(
      fake.ingress.map((rule) => rule.hostname).filter(Boolean),
    ).not.toContain("conflict.other.org");

    await service.removeCustomDomain(domain.id);
    expect(service.listCustomDomains(api.id)).toEqual([]);
    expect(fake.recordsFor("api.other.org")).toHaveLength(0);
    expect(
      service.status().hostnames.map((item) => item.hostname),
    ).not.toContain("api.other.org");
    expect(
      fake.ingress.map((rule) => rule.hostname).filter(Boolean),
    ).not.toContain("api.other.org");
    await expect(service.removeCustomDomain(domain.id)).rejects.toMatchObject({
      code: "CUSTOM_DOMAIN_NOT_FOUND",
      status: 404,
    });

    const second = await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "staging",
      hostname: "staging.other.org",
    });
    expect(second.environment).toBe("staging");
    await service.beforeAppDeleted(api);
    apps.delete(api.id);
    await service.afterAppDeleted(api);
    expect(fake.recordsFor("staging.other.org")).toHaveLength(0);
    expect(
      service.status().hostnames.map((item) => item.hostname),
    ).not.toContain("staging.other.org");
  });

  test("custom domains ignore TXT and MX records at the same name", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    fake.seedRecord({
      type: "TXT",
      name: "example.com",
      content: "v=spf1 -all",
      proxied: false,
    });
    fake.seedRecord({
      type: "MX",
      name: "example.com",
      content: "mx.example.com",
      proxied: false,
    });

    const domain = await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "production",
      hostname: "example.com",
    });
    expect(domain.hostname).toBe("example.com");
    expect(domain.url).toBe("https://example.com");
    expect(domain.zoneName).toBe("example.com");
    expect(fake.recordsFor("example.com")).toHaveLength(3);
    expect(
      fake.recordsFor("example.com").find((record) => record.type === "CNAME"),
    ).toMatchObject({
      name: "example.com",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    expect(service.status().lastSyncError).toBeNull();

    await service.removeCustomDomain(domain.id);
    expect(fake.recordsFor("example.com").map((record) => record.type)).toEqual(
      ["TXT", "MX"],
    );
  });

  test("renames generated hostnames and removes the old records", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    const staging = api.environments.find((env) => env.name === "staging")!;
    const production = api.environments.find(
      (env) => env.name === "production",
    )!;

    const renamed = await service.setSubdomain(api.id, "production", {
      subdomain: " WWW ",
    });
    expect(renamed).toMatchObject({ name: "production", subdomain: "www" });
    expect(apps.findEnvironment(api.id, "production")?.subdomain).toBe("www");
    expect(fake.recordsFor("www.example.com")).toEqual([
      expect.objectContaining({
        type: "CNAME",
        content: "tunnel-1.cfargotunnel.com",
        proxied: true,
      }),
    ]);
    expect(fake.recordsFor("api.example.com")).toHaveLength(0);
    expect(
      fake.ingress.find((rule) => rule.hostname === "www.example.com"),
    ).toEqual({
      hostname: "www.example.com",
      service: `http://127.0.0.1:${production.port}`,
      originRequest: {},
    });
    expect(
      fake.ingress.some((rule) => rule.hostname === "api.example.com"),
    ).toBe(false);
    expect(service.status().lastSyncError).toBeNull();
    expect(service.status().hostnames.map((item) => item.hostname)).toEqual([
      "api-staging.example.com",
      "www.example.com",
    ]);

    fake.seedRecord({
      type: "TXT",
      name: "example.com",
      content: "v=spf1 -all",
      proxied: false,
    });
    const apex = await service.setSubdomain(api.id, "staging", {
      subdomain: "@",
    });
    expect(apex.subdomain).toBe("@");
    expect(fake.recordsFor("example.com")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "TXT", content: "v=spf1 -all" }),
        expect.objectContaining({
          type: "CNAME",
          content: "tunnel-1.cfargotunnel.com",
          proxied: true,
        }),
      ]),
    );
    expect(fake.recordsFor("api-staging.example.com")).toHaveLength(0);
    expect(
      service.status().hostnames.find((item) => item.environment === "staging"),
    ).toMatchObject({
      hostname: "example.com",
      url: "https://example.com",
      target: `127.0.0.1:${staging.port}`,
    });

    const reset = await service.setSubdomain(api.id, "production", {
      subdomain: null,
    });
    expect(reset.subdomain).toBeNull();
    expect(fake.recordsFor("www.example.com")).toHaveLength(0);
    expect(fake.recordsFor("api.example.com")).toHaveLength(1);
    expect(service.status().hostnames.map((item) => item.hostname)).toEqual([
      "example.com",
      "api.example.com",
    ]);

    const current = apps.get(api.id);
    await service.beforeAppDeleted(current);
    apps.delete(api.id);
    await service.afterAppDeleted(current);
    expect(fake.recordsFor("example.com").map((record) => record.type)).toEqual(
      ["TXT"],
    );
  });

  test("rejects invalid and conflicting subdomains", async () => {
    const { apps, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    apps.create({ name: "web", repoUrl: "https://github.com/acme/web" });
    await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "staging",
      hostname: "shop.example.com",
    });

    for (const subdomain of [
      "Bad Label",
      "-dash",
      "dash-",
      "a.b",
      "hooks!",
      "x".repeat(64),
    ]) {
      await expect(
        service.setSubdomain(api.id, "production", { subdomain }),
      ).rejects.toMatchObject({ code: "INVALID_SUBDOMAIN", status: 400 });
    }
    await expect(
      service.setSubdomain(api.id, "production", { subdomain: 7 }),
    ).rejects.toMatchObject({ code: "INVALID_SUBDOMAIN", status: 400 });
    await expect(
      service.setSubdomain("missing", "production", { subdomain: "www" }),
    ).rejects.toMatchObject({ code: "APP_NOT_FOUND", status: 404 });

    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "hooks" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "web" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "api-staging" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "shop" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setSubdomain(api.id, "staging", { subdomain: "api" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    expect(apps.findEnvironment(api.id, "production")?.subdomain).toBeNull();
    expect(apps.findEnvironment(api.id, "staging")?.subdomain).toBeNull();
    expect(service.status().lastSyncError).toBeNull();
  });

  test("a DNS conflict rolls a subdomain change back", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    fake.seedRecord({
      type: "A",
      name: "www.example.com",
      content: "203.0.113.10",
      proxied: true,
    });

    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "www" }),
    ).rejects.toMatchObject({
      code: "DNS_RECORD_CONFLICT",
      status: 409,
      message:
        "DNS record for www.example.com already exists (A to 203.0.113.10). Remove that record in Cloudflare first.",
    });
    expect(apps.findEnvironment(api.id, "production")?.subdomain).toBeNull();
    expect(
      fake.recordsFor("www.example.com").map((record) => record.type),
    ).toEqual(["A"]);
    expect(fake.recordsFor("api.example.com")).toHaveLength(1);
    expect(fake.ingress.map((rule) => rule.hostname).filter(Boolean)).toEqual([
      "api-staging.example.com",
      "api.example.com",
      "hooks.example.com",
    ]);
    expect(service.status().lastSyncError).toBeNull();
    expect(service.status().hostnames.map((item) => item.hostname)).toEqual([
      "api-staging.example.com",
      "api.example.com",
    ]);
  });

  test("saves a subdomain without a Cloudflare API connection", async () => {
    const disconnected = createHarness();
    const api = disconnected.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const saved = await disconnected.service.setSubdomain(api.id, "staging", {
      subdomain: "preview",
    });
    expect(saved.subdomain).toBe("preview");
    expect(
      disconnected.apps.findEnvironment(api.id, "staging")?.subdomain,
    ).toBe("preview");

    const token = createHarness();
    const tokenApp = token.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await token.service.connect({
      mode: "token",
      tunnelToken: "my-tunnel-token",
    });
    const tokenSaved = await token.service.setSubdomain(
      tokenApp.id,
      "production",
      { subdomain: "www" },
    );
    expect(tokenSaved.subdomain).toBe("www");
    expect(token.fake.records).toHaveLength(0);
    expect(token.fake.ingress).toHaveLength(0);
  });

  test("custom domains need an API connection and unknown apps fail", async () => {
    const token = createHarness();
    const tokenApp = token.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await token.service.connect({
      mode: "token",
      tunnelToken: "my-tunnel-token",
    });
    await expect(
      token.service.addCustomDomain(tokenApp.id, {
        appId: tokenApp.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_API_MODE_REQUIRED",
      status: 409,
    });

    const fresh = createHarness();
    const app = fresh.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await expect(
      fresh.service.addCustomDomain(app.id, {
        appId: app.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_NOT_CONNECTED",
      status: 409,
    });
    await expect(
      fresh.service.removeCustomDomain("missing"),
    ).rejects.toMatchObject({
      code: "CUSTOM_DOMAIN_NOT_FOUND",
      status: 404,
    });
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
