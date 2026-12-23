import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { GitHubService } from "../src/integrations/github.ts";
import { SecretBox } from "../src/lib/secrets.ts";
import { FakeGitHubApi } from "./fake-github.ts";

let db: Database;
let apps: AppService;
let secrets: SecretBox;
let fake: FakeGitHubApi;
let webhookUrl: string | null;
let github: GitHubService;

beforeEach(() => {
  db = openDatabase(":memory:");
  apps = new AppService(db, { portStart: 27000, portEnd: 27099 });
  secrets = SecretBox.ephemeral();
  fake = new FakeGitHubApi();
  webhookUrl = "https://hooks.example.com/github";
  github = new GitHubService(db, apps, secrets, {
    fetch: fake.fetch,
    webhookUrl: () => webhookUrl,
  });
});

afterEach(() => {
  db.close();
});

async function connect(): Promise<void> {
  await github.connect({ token: "good-token" });
}

describe("GitHubService", () => {
  test("verifies the token, stores it encrypted and exposes it for source fetches", async () => {
    expect(github.accessToken()).toBeNull();
    await expect(github.connect({})).rejects.toMatchObject({
      code: "INVALID_GITHUB_TOKEN",
      status: 400,
    });
    await expect(
      github.connect({ token: "wrong-token" }),
    ).rejects.toMatchObject({ code: "GITHUB_TOKEN_INVALID", status: 400 });
    expect(github.status().connected).toBe(false);

    const status = await github.connect({ token: "good-token" });
    expect(status).toMatchObject({
      connected: true,
      login: "alice",
      webhookUrl,
      webhooks: [],
    });
    expect(JSON.stringify(status)).not.toContain("good-token");
    expect(github.accessToken()).toBe("good-token");
    const row = db
      .query("SELECT token_encrypted, webhook_secret_encrypted FROM github")
      .get() as { token_encrypted: string; webhook_secret_encrypted: string };
    expect(row.token_encrypted).not.toContain("good-token");
    expect(secrets.decrypt(row.token_encrypted)).toBe("good-token");
    const secret = github.webhookSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.decrypt(row.webhook_secret_encrypted)).toBe(secret!);
    const verify = fake.requests.find(
      (request) => request.method === "GET" && request.path === "/user",
    );
    expect(verify?.headers.get("user-agent")).toBe("Bunstation");
    expect(verify?.headers.get("x-github-api-version")).toBe("2022-11-28");
    await connect();
    expect(github.webhookSecret()).toBe(secret!);
    await github.disconnect();
    expect(github.accessToken()).toBeNull();
  });

  test("creates webhooks for existing and new apps", async () => {
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    const status = await github.connect({ token: "good-token" });
    expect(status.webhooks).toHaveLength(1);
    expect(status.webhooks[0]).toMatchObject({
      appName: "api",
      repo: "acme/api",
      url: webhookUrl!,
    });
    const hook = fake.findHook("acme/api", status.webhooks[0]!.hookId);
    expect(hook).toMatchObject({
      active: true,
      events: ["push"],
      config: {
        url: webhookUrl!,
        content_type: "json",
        secret: github.webhookSecret()!,
        insecure_ssl: "0",
      },
    });
    apps.create({ name: "web", repoUrl: "https://github.com/acme/web" });
    await github.trySync();
    const synced = github.status();
    expect(synced.webhooks.map((item) => item.repo).sort()).toEqual([
      "acme/api",
      "acme/web",
    ]);
    expect(synced.lastSyncError).toBeNull();
    expect(fake.hooksFor("acme/web")).toHaveLength(1);
  });

  test("only creates hooks for apps that deploy on push", async () => {
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const worker = apps.create({
      name: "worker",
      repoUrl: "https://github.com/acme/worker",
      deployMode: "ci",
    });
    const connected = await github.connect({ token: "good-token" });
    expect(connected.webhooks.map((item) => item.appName)).toEqual(["api"]);
    expect(fake.hooksFor("acme/api")).toHaveLength(1);
    expect(fake.hooksFor("acme/worker")).toHaveLength(0);

    fake.addHook("acme/worker", webhookUrl!, 90);
    await github.sync();
    expect(fake.hooksFor("acme/worker")).toHaveLength(0);
    expect(github.status().webhooks.map((item) => item.appId)).toEqual([
      api.id,
    ]);
    expect(
      github.status().webhooks.some((item) => item.appId === worker.id),
    ).toBe(false);

    apps.update(worker.id, { deployMode: "push" });
    await github.trySync();
    expect(fake.hooksFor("acme/worker")).toHaveLength(1);
    expect(
      github
        .status()
        .webhooks.map((item) => item.appName)
        .sort(),
    ).toEqual(["api", "worker"]);

    apps.update(api.id, { deployMode: "ci" });
    await github.trySync();
    expect(fake.hooksFor("acme/api")).toHaveLength(0);
    expect(github.status().webhooks.map((item) => item.appId)).toEqual([
      worker.id,
    ]);
    expect(github.status().lastSyncError).toBeNull();
  });

  test("adopts, updates and recreates hooks", async () => {
    apps.create({
      name: "existing",
      repoUrl: "https://github.com/acme/existing",
    });
    fake.addHook("acme/existing", webhookUrl!, 77);
    const adopted = await github.connect({ token: "good-token" });
    expect(adopted.webhooks[0]?.hookId).toBe(77);
    expect(fake.hooksFor("acme/existing")).toHaveLength(1);
    expect(
      fake.requests.some(
        (request) =>
          request.method === "POST" &&
          request.path === "/repos/acme/existing/hooks",
      ),
    ).toBe(false);

    webhookUrl = "https://hooks.new.example/github";
    await github.sync();
    expect(fake.findHook("acme/existing", 77)?.config.url).toBe(webhookUrl);
    fake.removeHook("acme/existing", 77);
    await github.sync();
    expect(github.status().webhooks).toHaveLength(1);
    expect(github.status().webhooks[0]?.hookId).not.toBe(77);
    expect(fake.hooksFor("acme/existing")).toHaveLength(1);
  });

  test("deletes hooks when an app is deleted and on disconnect", async () => {
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await connect();
    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    await github.trySync();
    expect(fake.hookCount()).toBe(2);
    await github.afterAppDeleted(api);
    apps.delete(api.id);
    expect(fake.hooksFor("acme/api")).toEqual([]);
    expect(github.status().webhooks.map((item) => item.appId)).toEqual([
      web.id,
    ]);
    await github.afterAppDeleted(web);
    apps.delete(web.id);
    expect(fake.hookCount()).toBe(0);
    apps.create({ name: "other", repoUrl: "https://github.com/acme/other" });
    await github.trySync();
    const disconnected = await github.disconnect();
    expect(disconnected).toMatchObject({
      connected: false,
      webhooks: [],
      webhookUrl: null,
    });
    expect(github.webhookSecret()).toBeNull();
    expect(fake.hookCount()).toBe(0);
  });

  test("records sync errors without losing the connection", async () => {
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    await connect();
    webhookUrl = null;
    await github.trySync();
    expect(github.status()).toMatchObject({
      connected: true,
      webhookUrl: null,
    });
    expect(github.status().lastSyncError).toContain("Connect Cloudflare");

    webhookUrl = "https://hooks.example.com/github";
    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    fake.failures.push({
      method: "POST",
      pathIncludes: "/repos/acme/web/hooks",
      status: 403,
      message: "Resource not accessible by personal access token",
    });
    await github.trySync();
    expect(github.status().lastSyncError).toContain(
      "Could not create the webhook",
    );
    expect(github.status().webhooks.some((item) => item.appId === web.id)).toBe(
      false,
    );
    fake.failures.length = 0;
    await github.sync();
    expect(github.status().lastSyncError).toBeNull();
    expect(github.status().webhooks.some((item) => item.appId === web.id)).toBe(
      true,
    );
    await github.disconnect();
    await expect(github.sync()).rejects.toMatchObject({
      code: "GITHUB_NOT_CONNECTED",
      status: 409,
    });
  });
});
