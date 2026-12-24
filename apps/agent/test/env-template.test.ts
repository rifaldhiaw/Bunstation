import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { EnvTemplateService } from "../src/services/env-templates.ts";
import { openDatabase } from "../src/lib/db.ts";
import {
  detectEnvTemplate,
  diagnoseDeploymentFailure,
  missingTemplateKeys,
  parseEnvTemplate,
} from "../src/lib/env-template.ts";

const dirs: string[] = [];
const SHA = "a".repeat(40);
const NOW = "2026-01-01T00:00:00.000Z";

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-env-template-"));
  dirs.push(dir);
  return dir;
}

function fakeResponse(
  routes: Record<string, unknown>,
  requests: Array<{ path: string; headers: Headers }> = [],
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(href);
    requests.push({
      path: `${url.pathname}${url.search}`,
      headers: new Headers(init?.headers),
    });
    const matched =
      routes[`${url.pathname}${url.search}`] ?? routes[url.pathname];
    if (matched === undefined) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (matched instanceof Response) return matched;
    return Response.json(matched);
  };
}

function filePayload(content: string) {
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(content),
    content: Buffer.from(content).toString("base64"),
  };
}

describe("env templates", () => {
  test("parses dotenv templates and skips Bunstation keys", () => {
    const template = parseEnvTemplate(
      [
        "# a comment",
        "BETTER_AUTH_SECRET=replace-with-secret",
        'export DATABASE_URL="postgres://localhost/db"',
        "PORT=3000",
        "# DATABASE_PATH=./data/app.db",
        "BETTER_AUTH_SECRET=final",
        "A=1 # trailing",
        "BAD KEY=x",
      ].join("\n"),
      ".env.example",
      SHA,
      NOW,
    );
    expect(template).toEqual({
      file: ".env.example",
      gitSha: SHA,
      detectedAt: NOW,
      keys: [
        {
          key: "BETTER_AUTH_SECRET",
          defaultValue: "replace-with-secret",
          optional: false,
        },
        {
          key: "DATABASE_URL",
          defaultValue: "postgres://localhost/db",
          optional: false,
        },
        {
          key: "DATABASE_PATH",
          defaultValue: "./data/app.db",
          optional: true,
        },
        { key: "A", defaultValue: "1", optional: false },
      ],
    });
  });

  test("detects the first template file in a build root", () => {
    const dir = makeDir();
    expect(detectEnvTemplate(dir, SHA)).toBeNull();
    writeFileSync(join(dir, ".env.sample"), "LOG_LEVEL=info\n");
    expect(detectEnvTemplate(dir, SHA)).toMatchObject({
      file: ".env.sample",
      keys: [{ key: "LOG_LEVEL", defaultValue: "info", optional: false }],
    });
    writeFileSync(join(dir, ".env.example"), "APP_KEY=secret\n");
    expect(detectEnvTemplate(dir, SHA)?.file).toBe(".env.example");
    expect(detectEnvTemplate(dir, SHA)?.keys[0]?.key).toBe("APP_KEY");
  });

  test("stores the latest template per app and clears it with the app", () => {
    const db = openDatabase(":memory:");
    const apps = new AppService(db);
    const service = new EnvTemplateService(db, apps);
    const app = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    expect(service.get(app.id)).toBeNull();
    const template = parseEnvTemplate(
      "API_TOKEN=replace-me\n# OPTIONAL_FLAG=1\n",
      ".env.example",
      SHA,
      NOW,
    );
    service.record(app.id, template);
    expect(service.get(app.id)).toEqual(template);
    service.record(app.id, null);
    expect(service.get(app.id)).toBeNull();

    const dir = makeDir();
    writeFileSync(join(dir, ".env.example"), "NEW_KEY=1\n");
    const detected = service.detectAndRecord(app.id, dir, SHA);
    expect(detected?.keys[0]).toEqual({
      key: "NEW_KEY",
      defaultValue: "1",
      optional: false,
    });
    expect(service.get(app.id)?.keys).toHaveLength(1);
    apps.delete(app.id);
    expect(service.get(app.id)).toBeNull();
    db.close();
  });

  test("scans a repo through the GitHub API without leaking the token", async () => {
    const db = openDatabase(":memory:");
    const apps = new AppService(db);
    const requests: Array<{ path: string; headers: Headers }> = [];
    const content =
      "BETTER_AUTH_SECRET=replace-me\n# DATABASE_PATH=./data/app.db\n";
    const service = new EnvTemplateService(db, apps, {
      token: () => "good-token",
      fetch: fakeResponse(
        {
          "/repos/acme/api": { default_branch: "main" },
          "/repos/acme/api/contents/.env.example?ref=main":
            filePayload(content),
        },
        requests,
      ),
    });
    const result = await service.scanRepo({
      repoUrl: "https://github.com/acme/api",
      rootDirectory: null,
    });
    expect(result.reason).toBeNull();
    expect(result.template?.file).toBe(".env.example");
    expect(result.template?.gitSha).toBeNull();
    expect(result.template?.keys).toEqual([
      {
        key: "BETTER_AUTH_SECRET",
        defaultValue: "replace-me",
        optional: false,
      },
      {
        key: "DATABASE_PATH",
        defaultValue: "./data/app.db",
        optional: true,
      },
    ]);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer good-token");

    const subdirRequests: Array<{ path: string; headers: Headers }> = [];
    const subdir = new EnvTemplateService(db, apps, {
      fetch: fakeResponse(
        {
          "/repos/acme/api": { default_branch: "main" },
          "/repos/acme/api/contents/.env.example?ref=main": new Response(
            JSON.stringify({ message: "Not Found" }),
            { status: 404 },
          ),
          "/repos/acme/api/contents/apps/api/.env.sample?ref=main":
            filePayload("APP_KEY=1\n"),
        },
        subdirRequests,
      ),
    });
    const subdirResult = await subdir.scanRepo({
      repoUrl: "https://github.com/acme/api.git",
      rootDirectory: "apps/api",
    });
    expect(subdirResult.template?.file).toBe(".env.sample");
    expect(subdirResult.template?.keys[0]?.key).toBe("APP_KEY");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer good-token");
    expect(subdirRequests[0]?.headers.get("authorization")).toBeNull();
    db.close();
  });

  test("reports scan failures as reasons", async () => {
    const db = openDatabase(":memory:");
    const apps = new AppService(db);
    const make = (routes: Record<string, unknown>): EnvTemplateService =>
      new EnvTemplateService(db, apps, { fetch: fakeResponse(routes) });

    expect(
      await make({}).scanRepo({
        repoUrl: "https://example.com/acme/api",
        rootDirectory: null,
      }),
    ).toEqual({
      template: null,
      reason: "Use a GitHub URL like https://github.com/owner/repo.",
    });
    expect(
      await make({}).scanRepo({
        repoUrl: "https://github.com/acme/api",
        rootDirectory: "../outside",
      }),
    ).toEqual({
      template: null,
      reason: "Root directory must stay in the repo.",
    });
    expect(
      await make({
        "/repos/acme/api": new Response(
          JSON.stringify({ message: "API rate limit exceeded" }),
          { status: 403 },
        ),
      }).scanRepo({
        repoUrl: "https://github.com/acme/api",
        rootDirectory: null,
      }),
    ).toMatchObject({
      template: null,
      reason: expect.stringContaining("rate limit"),
    });
    expect(
      await make({ "/repos/acme/api": { default_branch: "main" } }).scanRepo({
        repoUrl: "https://github.com/acme/api",
        rootDirectory: null,
      }),
    ).toMatchObject({
      template: null,
      reason: expect.stringContaining("No .env.example"),
    });
    expect(
      await make({
        "/repos/acme/api": { default_branch: "main" },
        "/repos/acme/api/contents/.env.example?ref=main": {
          encoding: "base64",
          size: 70_000,
          content: "",
        },
      }).scanRepo({
        repoUrl: "https://github.com/acme/api",
        rootDirectory: null,
      }),
    ).toMatchObject({
      template: null,
      reason: expect.stringContaining("larger than 64 KB"),
    });
    const offline = new EnvTemplateService(db, apps, {
      fetch: async () => {
        throw new Error("dns down");
      },
    });
    expect(
      await offline.scanRepo({
        repoUrl: "https://github.com/acme/api",
        rootDirectory: null,
      }),
    ).toMatchObject({
      template: null,
      reason: expect.stringContaining("Could not reach the GitHub API"),
    });
    db.close();
  });

  test("finds missing keys and diagnoses common failures", () => {
    const template = parseEnvTemplate(
      "BETTER_AUTH_SECRET=replace-me\nBETTER_AUTH_URL=http://localhost:3000\n# DATABASE_PATH=./data/app.db\n",
      ".env.example",
      null,
      NOW,
    );
    expect(
      missingTemplateKeys(template, {
        BETTER_AUTH_SECRET: "s".repeat(32),
      }).map((item) => item.key),
    ).toEqual(["BETTER_AUTH_URL"]);
    expect(
      missingTemplateKeys(template, {
        BETTER_AUTH_SECRET: "",
        BETTER_AUTH_URL: "https://app.example.com",
      }).map((item) => item.key),
    ).toEqual(["BETTER_AUTH_SECRET"]);

    expect(
      diagnoseDeploymentFailure(
        [
          "Error: EROFS: read-only file system, mkdir '/var/lib/bunstation/apps/app/releases/1/app/data'",
        ],
        "Health check failed",
      ),
    ).toEqual([
      "The app writes beside its code in the read-only release. Write to DATA_DIR, or keep it in data/ beside the code, which maps to DATA_DIR.",
    ]);
    expect(
      diagnoseDeploymentFailure(
        [],
        "You are using the default secret. Please set BETTER_AUTH_SECRET",
      ),
    ).toEqual([
      "Set BETTER_AUTH_SECRET in Env vars (use Generate for a random secret).",
    ]);
    expect(
      diagnoseDeploymentFailure([], "Error: Invalid origin header"),
    ).toEqual([
      "Set BETTER_AUTH_URL in Env vars to this environment's public URL.",
    ]);
    expect(
      diagnoseDeploymentFailure(["all good"], "Health check failed"),
    ).toEqual([]);
    expect(
      diagnoseDeploymentFailure(
        [
          "env template: .env.example suggests BETTER_AUTH_SECRET, BETTER_AUTH_URL",
          "env check: missing BETTER_AUTH_SECRET, BETTER_AUTH_URL on staging",
        ],
        "Health check failed",
      ),
    ).toEqual([]);
    expect(
      diagnoseDeploymentFailure(
        [],
        "error: Can't find meta/_journal.json file",
      ),
    ).toEqual([
      "The migrations folder wasn't found. Resolve runtime app files from import.meta.dir, and write runtime files to DATA_DIR.",
    ]);
    expect(
      diagnoseDeploymentFailure(
        [],
        "error: Can't find meta/_journal.json file",
        "bundle",
      ),
    ).toEqual([
      "The migrations folder wasn't found. Bundle and AOT releases copy top-level app folders only: keep migrations folders at the app root, not under src/, and write runtime files to DATA_DIR.",
    ]);
  });
});
