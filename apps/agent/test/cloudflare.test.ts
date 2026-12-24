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

interface FakeAccessApp {
  id: string;
  name: string;
  domain: string;
  policies: Array<{ id: string; precedence: number }>;
}

interface FakeAccessPolicy {
  id: string;
  name: string;
  decision: string;
  include: unknown[];
}

class FakeCloudflare {
  readonly zones = [
    { id: "zone-1", name: "example.com", account: { id: "acct-1" } },
    { id: "zone-2", name: "other.org", account: { id: "acct-1" } },
  ];
  readonly tunnels: FakeTunnel[] = [];
  readonly records: FakeDnsRecord[] = [];
  readonly accessApps: FakeAccessApp[] = [];
  readonly accessPolicies: FakeAccessPolicy[] = [];
  accessError: { status: number; message: string } | null = null;
  ingress: Array<{ hostname?: string; service: string }> = [];
  private nextRecord = 1;
  private nextTunnel = 1;
  private nextAccess = 1;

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
    if (
      new Headers(init?.headers).get("authorization") !== "Bearer good-token"
    ) {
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
      const tunnel = this.tunnels.find((item) => item.id === tunnelMatch[1]);
      if (!tunnel) return this.error(404, "Tunnel not found");
      if (method === "GET" && tunnelMatch[2] === "token") {
        return this.respond(tunnel.token);
      }
      if (method === "PUT" && tunnelMatch[2] === "configurations") {
        const config = (body.config ?? {}) as {
          ingress?: Array<{ hostname?: string; service: string }>;
        };
        this.ingress = config.ingress ?? [];
        return this.respond({ ingress: this.ingress });
      }
    }
    const recordsMatch = /^\/zones\/([^/]+)\/dns_records$/.exec(path);
    if (recordsMatch) {
      const zoneId = recordsMatch[1]!;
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
      const record = this.records.find(
        (item) => item.id === recordMatch[2] && item.zoneId === recordMatch[1],
      );
      if (!record) return this.error(404, "Record not found");
      if (method === "DELETE") {
        this.records.splice(this.records.indexOf(record), 1);
        return this.respond({ id: record.id });
      }
    }
    if (path === "/accounts/acct-1/access/policies" && method === "POST") {
      if (this.accessError) {
        return this.error(this.accessError.status, this.accessError.message);
      }
      const policy: FakeAccessPolicy = {
        id: `policy-${this.nextAccess++}`,
        name: String(body.name ?? ""),
        decision: String(body.decision ?? ""),
        include: (body.include ?? []) as unknown[],
      };
      this.accessPolicies.push(policy);
      return this.respond(policy);
    }
    const policyMatch = /^\/accounts\/acct-1\/access\/policies\/([^/]+)$/.exec(
      path,
    );
    if (policyMatch && method === "DELETE") {
      const index = this.accessPolicies.findIndex(
        (policy) => policy.id === policyMatch[1],
      );
      if (index < 0) return this.error(404, "Policy not found");
      this.accessPolicies.splice(index, 1);
      return this.respond({ id: policyMatch[1] });
    }
    if (path === "/accounts/acct-1/access/apps" && method === "POST") {
      if (this.accessError) {
        return this.error(this.accessError.status, this.accessError.message);
      }
      const app: FakeAccessApp = {
        id: `access-app-${this.nextAccess++}`,
        name: String(body.name ?? ""),
        domain: String(body.domain ?? ""),
        policies: (body.policies ?? []) as Array<{
          id: string;
          precedence: number;
        }>,
      };
      this.accessApps.push(app);
      return this.respond(app);
    }
    const accessAppMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)$/.exec(
      path,
    );
    if (accessAppMatch) {
      const index = this.accessApps.findIndex(
        (app) => app.id === accessAppMatch[1],
      );
      if (method === "GET") {
        if (this.accessError) {
          return this.error(this.accessError.status, this.accessError.message);
        }
        if (index < 0) return this.error(404, "Access application not found");
        return this.respond(this.accessApps[index]);
      }
      if (method === "PUT") {
        if (this.accessError) {
          return this.error(this.accessError.status, this.accessError.message);
        }
        if (index < 0) return this.error(404, "Access application not found");
        const app = this.accessApps[index]!;
        app.name = String(body.name ?? app.name);
        app.domain = String(body.domain ?? app.domain);
        app.policies = (body.policies ?? app.policies) as Array<{
          id: string;
          precedence: number;
        }>;
        return this.respond(app);
      }
      if (method === "DELETE") {
        if (index < 0) return this.error(404, "Access application not found");
        this.accessApps.splice(index, 1);
        return this.respond({ id: accessAppMatch[1] });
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
      JSON.stringify({ success: false, errors: [{ message }], result: null }),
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
    const { db, apps, box, fake, service } = createHarness();
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });

    const connected = await service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    expect(connected).toMatchObject({
      connected: true,
      mode: "api",
      zoneName: "example.com",
      tunnelId: "tunnel-1",
      tunnelName: "bunstation-example.com",
      cloudflaredRunning: true,
      lastSyncError: null,
    });
    expect(
      connected.hostnames.map((item) => `${item.hostname}->${item.target}`),
    ).toEqual([
      "api-staging.example.com->127.0.0.1:20000",
      "api.example.com->127.0.0.1:20001",
    ]);
    expect(fake.ingress.map((rule) => rule.hostname ?? rule.service)).toEqual([
      "api-staging.example.com",
      "api.example.com",
      "hooks.example.com",
      "http_status:404",
    ]);
    expect(fake.ingress[0]?.service).toBe("http://127.0.0.1:20000");
    expect(fake.records).toHaveLength(3);
    expect(fake.records[0]).toMatchObject({
      type: "CNAME",
      name: "api-staging.example.com",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    const row = db
      .query(
        "SELECT api_token_encrypted, tunnel_token_encrypted FROM cloudflare WHERE id = 1",
      )
      .get() as { api_token_encrypted: string; tunnel_token_encrypted: string };
    expect(row.api_token_encrypted).not.toContain("good-token");
    expect(box.decrypt(row.api_token_encrypted)).toBe("good-token");
    expect(box.decrypt(row.tunnel_token_encrypted)).toBe("tunnel-token-1");

    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    await service.trySync();
    expect(service.status().lastSyncError).toBeNull();
    expect(service.status().hostnames.map((item) => item.hostname)).toContain(
      "web.example.com",
    );
    apps.delete(web.id);
    await service.afterAppDeleted(web);
    expect(fake.recordsFor("web.example.com")).toHaveLength(0);
    expect(fake.ingress.map((rule) => rule.hostname).filter(Boolean)).toEqual([
      "api-staging.example.com",
      "api.example.com",
      "hooks.example.com",
    ]);
    const disconnected = await service.disconnect();
    expect(disconnected).toMatchObject({
      connected: false,
      hostnames: [],
      cloudflaredRunning: false,
    });
    expect(
      (
        db.query("SELECT COUNT(*) AS count FROM cloudflare").get() as {
          count: number;
        }
      ).count,
    ).toBe(0);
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
    expect(connected.lastSyncError).toContain(
      "DNS record for api.example.com already exists",
    );
    expect((await service.status()).lastSyncError).toContain("already exists");
    fake.records.splice(0, fake.records.length);
    await service.trySync();
    expect(service.status().lastSyncError).toBeNull();
    expect(fake.recordsFor("hooks.example.com")).toHaveLength(1);

    const fresh = createHarness();
    await expect(
      fresh.service.connect({ apiToken: "bad-token", zoneName: "example.com" }),
    ).rejects.toThrow("Invalid API Token");
  });

  test("manages custom domains in any zone on the account", async () => {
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
    expect(fake.recordsFor("api.other.org")).toEqual([
      expect.objectContaining({
        zoneId: "zone-2",
        type: "CNAME",
        content: "tunnel-1.cfargotunnel.com",
        proxied: true,
      }),
    ]);
    expect(
      fake.ingress.find((rule) => rule.hostname === "api.other.org"),
    ).toMatchObject({
      service: `http://127.0.0.1:${production.port}`,
    });
    expect(service.status().lastSyncError).toBeNull();

    for (const hostname of [
      "api.other.org",
      "api.example.com",
      "hooks.example.com",
    ]) {
      await expect(
        service.addCustomDomain(api.id, {
          appId: api.id,
          environment: "staging",
          hostname,
        }),
      ).rejects.toMatchObject({ code: "CUSTOM_DOMAIN_EXISTS", status: 409 });
    }
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "not a hostname",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CUSTOM_DOMAIN", status: 400 });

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
    ).rejects.toMatchObject({ code: "DNS_RECORD_CONFLICT", status: 409 });
    expect(service.listCustomDomains(api.id)).toEqual([domain]);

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
    const apex = await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "production",
      hostname: "example.com",
    });
    expect(apex).toMatchObject({
      hostname: "example.com",
      url: "https://example.com",
    });
    expect(fake.recordsFor("example.com")).toHaveLength(3);
    expect(
      fake.recordsFor("example.com").find((record) => record.type === "CNAME"),
    ).toMatchObject({ content: "tunnel-1.cfargotunnel.com", proxied: true });
    await service.removeCustomDomain(apex.id);
    expect(fake.recordsFor("example.com").map((record) => record.type)).toEqual(
      ["TXT", "MX"],
    );

    await service.removeCustomDomain(domain.id);
    expect(service.listCustomDomains(api.id)).toEqual([]);
    expect(fake.recordsFor("api.other.org")).toHaveLength(0);
    await expect(service.removeCustomDomain(domain.id)).rejects.toMatchObject({
      code: "CUSTOM_DOMAIN_NOT_FOUND",
      status: 404,
    });

    await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "staging",
      hostname: "staging.other.org",
    });
    await service.beforeAppDeleted(api);
    apps.delete(api.id);
    await service.afterAppDeleted(api);
    expect(fake.recordsFor("staging.other.org")).toHaveLength(0);
  });

  test("renames generated hostnames and removes the old records", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    const staging = api.environments.find((env) => env.name === "staging")!;
    const production = api.environments.find(
      (env) => env.name === "production",
    )!;

    const renamed = await service.setSubdomain(api.id, "production", {
      subdomain: " WWW ",
    });
    expect(renamed).toMatchObject({ name: "production", subdomain: "www" });
    expect(fake.recordsFor("www.example.com")).toEqual([
      expect.objectContaining({
        type: "CNAME",
        content: "tunnel-1.cfargotunnel.com",
      }),
    ]);
    expect(fake.recordsFor("api.example.com")).toHaveLength(0);
    expect(
      fake.ingress.find((rule) => rule.hostname === "www.example.com")?.service,
    ).toBe(`http://127.0.0.1:${production.port}`);
    expect(
      fake.ingress.some((rule) => rule.hostname === "api.example.com"),
    ).toBe(false);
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
        expect.objectContaining({ type: "TXT" }),
        expect.objectContaining({ type: "CNAME" }),
      ]),
    );
    expect(fake.recordsFor("api-staging.example.com")).toHaveLength(0);
    expect(
      service.status().hostnames.find((item) => item.environment === "staging"),
    ).toMatchObject({
      hostname: "example.com",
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

  test("rejects invalid and conflicting subdomains and rolls back DNS conflicts", async () => {
    const { apps, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    apps.create({ name: "web", repoUrl: "https://github.com/acme/web" });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    await service.addCustomDomain(api.id, {
      appId: api.id,
      environment: "staging",
      hostname: "shop.example.com",
    });

    for (const subdomain of ["Bad Label", "a.b", "hooks!", "x".repeat(64)]) {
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

    for (const subdomain of ["hooks", "web", "api-staging", "shop"]) {
      await expect(
        service.setSubdomain(api.id, "production", { subdomain }),
      ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    }
    await expect(
      service.setSubdomain(api.id, "staging", { subdomain: "api" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    expect(apps.findEnvironment(api.id, "production")?.subdomain).toBeNull();
    expect(apps.findEnvironment(api.id, "staging")?.subdomain).toBeNull();
    expect(service.status().lastSyncError).toBeNull();

    const rollback = createHarness();
    const rollbackApi = rollback.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await rollback.service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    rollback.fake.seedRecord({
      type: "A",
      name: "www.example.com",
      content: "203.0.113.10",
      proxied: true,
    });
    await expect(
      rollback.service.setSubdomain(rollbackApi.id, "production", {
        subdomain: "www",
      }),
    ).rejects.toMatchObject({ code: "DNS_RECORD_CONFLICT", status: 409 });
    expect(
      rollback.apps.findEnvironment(rollbackApi.id, "production")?.subdomain,
    ).toBeNull();
    expect(
      rollback.fake.recordsFor("www.example.com").map((record) => record.type),
    ).toEqual(["A"]);
    expect(rollback.fake.recordsFor("api.example.com")).toHaveLength(1);
    expect(rollback.service.status().lastSyncError).toBeNull();
  });

  test("connects in tunnel token mode without calling the Cloudflare API", async () => {
    const { db, apps, box, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });

    const connected = await service.connect({
      mode: "token",
      tunnelToken: "my-tunnel-token",
    });
    expect(connected).toMatchObject({
      connected: true,
      mode: "token",
      zoneName: null,
      tunnelId: null,
      hostnames: [],
      cloudflaredRunning: true,
      lastSyncError: null,
    });
    expect(fake.records).toHaveLength(0);
    expect(fake.tunnels).toHaveLength(0);
    expect(fake.ingress).toHaveLength(0);
    const row = db
      .query(
        "SELECT mode, zone_name, tunnel_token_encrypted FROM cloudflare WHERE id = 1",
      )
      .get() as {
      mode: string;
      zone_name: string;
      tunnel_token_encrypted: string;
    };
    expect(row).toMatchObject({ mode: "token", zone_name: "" });
    expect(box.decrypt(row.tunnel_token_encrypted)).toBe("my-tunnel-token");

    await service.sync();
    expect(service.status().lastSyncError).toBeNull();
    expect(
      (await service.setSubdomain(api.id, "production", { subdomain: "www" }))
        .subdomain,
    ).toBe("www");
    expect(fake.records).toHaveLength(0);
    expect(fake.ingress).toHaveLength(0);
    await expect(
      service.addCustomDomain(api.id, {
        appId: api.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_API_MODE_REQUIRED",
      status: 409,
    });
    await expect(
      service.connect({ mode: "token", tunnelToken: "   " }),
    ).rejects.toMatchObject({ code: "INVALID_TUNNEL_TOKEN", status: 400 });
    await expect(
      service.connect({ mode: "weird", tunnelToken: "my-tunnel-token" }),
    ).rejects.toMatchObject({ code: "INVALID_CLOUDFLARE_MODE", status: 400 });
    expect(await service.disconnect()).toMatchObject({
      connected: false,
      mode: null,
      cloudflaredRunning: false,
    });

    const fresh = createHarness();
    const freshApp = fresh.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    expect(
      (
        await fresh.service.setSubdomain(freshApp.id, "staging", {
          subdomain: "preview",
        })
      ).subdomain,
    ).toBe("preview");
    await expect(
      fresh.service.addCustomDomain(freshApp.id, {
        appId: freshApp.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_NOT_CONNECTED",
      status: 409,
    });
  });

  test("puts the dashboard behind Cloudflare Access and takes it down again", async () => {
    const { fake, service } = createHarness();
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    expect(service.status().dashboardAccess).toEqual({
      enabled: false,
      subdomain: null,
      hostname: "bunstation.example.com",
      url: "https://bunstation.example.com",
    });
    expect(
      fake.ingress.some((rule) => rule.hostname === "bunstation.example.com"),
    ).toBe(false);
    expect(fake.recordsFor("bunstation.example.com")).toHaveLength(0);

    const enabled = await service.setDashboardAccess({ enabled: true });
    expect(enabled.dashboardAccess).toEqual({
      enabled: true,
      subdomain: null,
      hostname: "bunstation.example.com",
      url: "https://bunstation.example.com",
    });
    expect(fake.accessPolicies).toHaveLength(1);
    expect(fake.accessPolicies[0]).toMatchObject({
      name: "Bunstation dashboard",
      decision: "allow",
      include: [{ cloudflare_account_member: { account_id: "acct-1" } }],
    });
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]).toMatchObject({
      name: "Bunstation dashboard",
      domain: "bunstation.example.com",
      policies: [{ id: fake.accessPolicies[0]!.id, precedence: 1 }],
    });
    expect(
      fake.ingress.find((rule) => rule.hostname === "bunstation.example.com")
        ?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(fake.recordsFor("bunstation.example.com")).toEqual([
      expect.objectContaining({
        type: "CNAME",
        content: "tunnel-1.cfargotunnel.com",
        proxied: true,
      }),
    ]);
    expect(service.status().lastSyncError).toBeNull();

    await service.setDashboardAccess({ enabled: true });
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessPolicies).toHaveLength(1);

    fake.accessApps.splice(0, 1);
    await service.trySync();
    expect(service.status().lastSyncError).toBeNull();
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessPolicies).toHaveLength(1);
    expect(fake.accessApps[0]!.domain).toBe("bunstation.example.com");

    const disabled = await service.setDashboardAccess({ enabled: false });
    expect(disabled.dashboardAccess).toMatchObject({ enabled: false });
    expect(
      fake.ingress.some((rule) => rule.hostname === "bunstation.example.com"),
    ).toBe(false);
    expect(fake.recordsFor("bunstation.example.com")).toHaveLength(0);
    expect(fake.accessApps).toHaveLength(0);
    expect(fake.accessPolicies).toHaveLength(0);
    expect(service.status().lastSyncError).toBeNull();

    await service.setDashboardAccess({ enabled: true });
    await service.disconnect();
    expect(fake.accessApps).toHaveLength(0);
    expect(fake.accessPolicies).toHaveLength(0);
  });

  test("explains the Cloudflare Access setup step and rolls back a failed enable", async () => {
    const { apps, fake, service } = createHarness();
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    fake.accessError = {
      status: 403,
      message: "Unauthorized to access requested resource",
    };

    let message = "";
    try {
      await service.setDashboardAccess({ enabled: true });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("one.dash.cloudflare.com");
    expect(message).toContain("Access: Apps and Policies: Edit");
    await expect(
      service.setDashboardAccess({ enabled: true }),
    ).rejects.toMatchObject({ status: 400, code: "CLOUDFLARE_ACCESS_SETUP" });
    const status = service.status();
    expect(status.dashboardAccess.enabled).toBe(false);
    expect(
      fake.ingress.some((rule) => rule.hostname === "bunstation.example.com"),
    ).toBe(false);
    expect(fake.recordsFor("bunstation.example.com")).toHaveLength(0);
    expect(fake.accessApps).toHaveLength(0);
    expect(fake.accessPolicies).toHaveLength(0);
    expect(status.hostnames.map((item) => item.hostname)).toEqual([
      "api-staging.example.com",
      "api.example.com",
    ]);

    fake.accessError = null;
    expect(
      (await service.setDashboardAccess({ enabled: true })).dashboardAccess
        .enabled,
    ).toBe(true);
  });

  test("reserves the dashboard hostname and needs the API connection", async () => {
    const harness = createHarness();
    await expect(
      harness.service.setDashboardAccess({ enabled: true }),
    ).rejects.toMatchObject({ code: "CLOUDFLARE_NOT_CONNECTED", status: 409 });
    await harness.service.connect({
      mode: "token",
      tunnelToken: "my-tunnel-token",
    });
    await expect(
      harness.service.setDashboardAccess({ enabled: true }),
    ).rejects.toMatchObject({
      code: "CLOUDFLARE_API_MODE_REQUIRED",
      status: 409,
    });
    await expect(
      harness.service.setDashboardAccess({ enabled: "yes" }),
    ).rejects.toMatchObject({ status: 400 });
    expect(harness.service.status().dashboardAccess).toEqual({
      enabled: false,
      subdomain: null,
      hostname: null,
      url: null,
    });

    const { apps, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "bunstation" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    expect(() =>
      apps.create({
        name: "bunstation",
        repoUrl: "https://github.com/acme/bunstation",
      }),
    ).toThrow("reserved");

    await service.setDashboardAccess({ enabled: true });
    await expect(
      service.addCustomDomain(api.id, {
        environment: "staging",
        hostname: "bunstation.example.com",
      }),
    ).rejects.toMatchObject({ code: "CUSTOM_DOMAIN_EXISTS", status: 409 });

    const other = createHarness();
    const otherApp = other.apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await other.service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    await other.service.addCustomDomain(otherApp.id, {
      environment: "staging",
      hostname: "bunstation.example.com",
    });
    await expect(
      other.service.setDashboardAccess({ enabled: true }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    expect(other.fake.accessApps).toHaveLength(0);
    expect(other.service.status().dashboardAccess.enabled).toBe(false);
  });

  test("edits the dashboard hostname like an app subdomain", async () => {
    const { apps, fake, service } = createHarness();
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });

    const planned = await service.setDashboardSubdomain({
      subdomain: " Studio ",
    });
    expect(planned.dashboardAccess).toEqual({
      enabled: false,
      subdomain: "studio",
      hostname: "studio.example.com",
      url: "https://studio.example.com",
    });
    expect(
      fake.ingress.some((rule) => rule.hostname === "studio.example.com"),
    ).toBe(false);
    expect(fake.accessApps).toHaveLength(0);

    const enabled = await service.setDashboardAccess({ enabled: true });
    expect(enabled.dashboardAccess).toMatchObject({
      enabled: true,
      subdomain: "studio",
      hostname: "studio.example.com",
    });
    expect(fake.accessApps[0]).toMatchObject({ domain: "studio.example.com" });
    expect(
      fake.ingress.find((rule) => rule.hostname === "studio.example.com")
        ?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(fake.recordsFor("studio.example.com")).toHaveLength(1);
    const appId = fake.accessApps[0]!.id;

    await expect(
      service.setSubdomain(api.id, "production", { subdomain: "studio" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });

    const renamed = await service.setDashboardSubdomain({ subdomain: "panel" });
    expect(renamed.dashboardAccess).toMatchObject({
      enabled: true,
      subdomain: "panel",
      hostname: "panel.example.com",
    });
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]).toMatchObject({ domain: "panel.example.com" });
    expect(fake.accessApps[0]!.id).not.toBe(appId);
    expect(fake.accessApps.some((app) => app.id === appId)).toBe(false);
    expect(fake.accessPolicies).toHaveLength(1);
    expect(
      fake.ingress.find((rule) => rule.hostname === "panel.example.com")
        ?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(
      fake.ingress.some((rule) => rule.hostname === "studio.example.com"),
    ).toBe(false);
    expect(fake.recordsFor("panel.example.com")).toHaveLength(1);
    expect(fake.recordsFor("studio.example.com")).toHaveLength(0);
    expect(service.status().lastSyncError).toBeNull();

    const apex = await service.setDashboardSubdomain({ subdomain: "@" });
    expect(apex.dashboardAccess).toMatchObject({
      subdomain: "@",
      hostname: "example.com",
      url: "https://example.com",
    });
    expect(
      fake.ingress.find((rule) => rule.hostname === "example.com")?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(fake.recordsFor("panel.example.com")).toHaveLength(0);

    const reset = await service.setDashboardSubdomain({ subdomain: null });
    expect(reset.dashboardAccess).toEqual({
      enabled: true,
      subdomain: null,
      hostname: "bunstation.example.com",
      url: "https://bunstation.example.com",
    });
    expect(fake.accessApps[0]).toMatchObject({
      domain: "bunstation.example.com",
    });
    expect(fake.recordsFor("bunstation.example.com")).toHaveLength(1);

    await expect(
      service.setDashboardSubdomain({ subdomain: "hooks" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setDashboardSubdomain({ subdomain: "api" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    await expect(
      service.setDashboardSubdomain({ subdomain: "Bad Label" }),
    ).rejects.toMatchObject({ code: "INVALID_SUBDOMAIN", status: 400 });
    await expect(
      service.setDashboardSubdomain({ subdomain: 7 }),
    ).rejects.toMatchObject({ code: "INVALID_SUBDOMAIN", status: 400 });
    await service.addCustomDomain(api.id, {
      environment: "staging",
      hostname: "shop.example.com",
    });
    await expect(
      service.setDashboardSubdomain({ subdomain: "shop" }),
    ).rejects.toMatchObject({ code: "SUBDOMAIN_CONFLICT", status: 409 });
    expect(service.status().dashboardAccess.hostname).toBe(
      "bunstation.example.com",
    );

    fake.accessError = { status: 403, message: "Unauthorized" };
    await expect(
      service.setDashboardSubdomain({ subdomain: "panel" }),
    ).rejects.toMatchObject({ code: "CLOUDFLARE_ACCESS_SETUP", status: 400 });
    expect(service.status().dashboardAccess).toMatchObject({
      enabled: true,
      subdomain: null,
      hostname: "bunstation.example.com",
    });
    fake.accessError = null;
    await service.trySync();
    expect(
      fake.ingress.find((rule) => rule.hostname === "bunstation.example.com")
        ?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(fake.accessApps[0]).toMatchObject({
      domain: "bunstation.example.com",
    });
    expect(service.status().lastSyncError).toBeNull();

    // A later app that takes the dashboard label fails the sync loudly
    // instead of silently shadowing the dashboard hostname.
    await service.setDashboardSubdomain({ subdomain: "studio" });
    apps.create({
      name: "studio",
      repoUrl: "https://github.com/acme/studio",
    });
    await service.trySync();
    expect(service.status().lastSyncError).toContain("and by dashboard access");
  });

  test("migrates a dashboard access app left on the legacy hostname", async () => {
    const { apps, db, fake, service } = createHarness();
    apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await service.connect({ apiToken: "good-token", zoneName: "example.com" });
    fake.accessPolicies.push({
      id: "policy-legacy",
      name: "Bunstation dashboard",
      decision: "allow",
      include: [],
    });
    fake.accessApps.push({
      id: "access-app-legacy",
      name: "Bunstation dashboard",
      domain: "dashboard.example.com",
      policies: [{ id: "policy-legacy", precedence: 1 }],
    });
    fake.seedRecord({
      type: "CNAME",
      name: "dashboard.example.com",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    db.query(
      `UPDATE cloudflare
       SET dashboard_access = 1, dashboard_access_app_id = 'access-app-legacy',
           dashboard_access_policy_id = 'policy-legacy'
       WHERE id = 1`,
    ).run();

    await service.trySync();
    expect(service.status().lastSyncError).toBeNull();
    expect(service.status().dashboardAccess).toEqual({
      enabled: true,
      subdomain: null,
      hostname: "bunstation.example.com",
      url: "https://bunstation.example.com",
    });
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]).toMatchObject({
      domain: "bunstation.example.com",
    });
    expect(fake.accessApps.some((app) => app.id === "access-app-legacy")).toBe(
      false,
    );
    expect(fake.accessPolicies).toHaveLength(1);
    expect(fake.accessPolicies[0]!.id).not.toBe("policy-legacy");
    expect(
      fake.ingress.find((rule) => rule.hostname === "bunstation.example.com")
        ?.service,
    ).toBe("http://127.0.0.1:7777");
    expect(
      fake.ingress.some((rule) => rule.hostname === "dashboard.example.com"),
    ).toBe(false);
    expect(fake.recordsFor("bunstation.example.com")).toHaveLength(1);
    expect(fake.recordsFor("dashboard.example.com")).toHaveLength(0);

    // The stale CNAME is kept when an app now runs on dashboard.<zone>.
    const other = createHarness();
    other.apps.create({
      name: "dashboard",
      repoUrl: "https://github.com/acme/dashboard",
    });
    await other.service.connect({
      apiToken: "good-token",
      zoneName: "example.com",
    });
    other.fake.accessPolicies.push({
      id: "policy-legacy",
      name: "Bunstation dashboard",
      decision: "allow",
      include: [],
    });
    other.fake.accessApps.push({
      id: "access-app-legacy",
      name: "Bunstation dashboard",
      domain: "dashboard.example.com",
      policies: [{ id: "policy-legacy", precedence: 1 }],
    });
    other.db
      .query(
        `UPDATE cloudflare
         SET dashboard_access = 1,
             dashboard_access_app_id = 'access-app-legacy',
             dashboard_access_policy_id = 'policy-legacy'
         WHERE id = 1`,
      )
      .run();
    await other.service.trySync();
    expect(other.service.status().lastSyncError).toBeNull();
    expect(other.fake.recordsFor("dashboard.example.com")).toHaveLength(1);
    expect(
      other.fake.ingress.find(
        (rule) => rule.hostname === "dashboard.example.com",
      )?.service,
    ).toBe("http://127.0.0.1:20001");
    expect(
      other.fake.ingress.find(
        (rule) => rule.hostname === "bunstation.example.com",
      )?.service,
    ).toBe("http://127.0.0.1:7777");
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
