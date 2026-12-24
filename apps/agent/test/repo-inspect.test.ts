import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { EnvTemplateService } from "../src/services/env-templates.ts";
import { openDatabase } from "../src/lib/db.ts";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function filePayload(content: string) {
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(content),
    content: Buffer.from(content).toString("base64"),
  };
}

function fakeResponse(routes: Record<string, unknown>) {
  return async (input: string | URL | Request): Promise<Response> => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(href);
    const key = `${url.pathname}${url.search}`;
    const matched = routes[key] ?? routes[url.pathname];
    if (matched === undefined) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (matched instanceof Response) return matched;
    return Response.json(matched);
  };
}

function makeService(routes: Record<string, unknown>): EnvTemplateService {
  const db = openDatabase(":memory:");
  databases.push(db);
  return new EnvTemplateService(db, new AppService(db), {
    fetch: fakeResponse(routes),
  });
}

function listing(names: string[]) {
  return names.map((name) => ({
    name,
    type: name.includes(".") ? "file" : "dir",
  }));
}

describe("repo inspection", () => {
  test("reports Nitro and Vite signals for a Vite+Nitro repo", async () => {
    const root = `/repos/acme/app/contents?ref=main`;
    const service = makeService({
      "/repos/acme/app": { default_branch: "main" },
      [root]: listing([
        "package.json",
        "vite.config.ts",
        "nitro.config.ts",
        ".env.example",
      ]),
      "/repos/acme/app/contents/package.json?ref=main": filePayload(
        JSON.stringify({
          dependencies: { nitro: "^3.0.0" },
          devDependencies: { vite: "^8.0.0" },
          scripts: { build: "vite build", start: "nitro serve" },
        }),
      ),
      "/repos/acme/app/contents/.env.example?ref=main": filePayload(
        "SECRET_KEY=change-me\n",
      ),
    });
    const result = await service.inspectRepo({
      repoUrl: "https://github.com/acme/app",
      rootDirectory: null,
    });
    expect(result.reason).toBeNull();
    expect(result.repo).toEqual({
      owner: "acme",
      repo: "app",
      url: "https://github.com/acme/app",
      defaultBranch: "main",
    });
    expect(result.signals).toEqual({
      hasPackageJson: true,
      vite: true,
      nitro: true,
      reactRouter: false,
      startScript: true,
      entry: null,
    });
    expect(result.template?.file).toBe(".env.example");
    expect(result.template?.keys[0]?.key).toBe("SECRET_KEY");
  });

  test("reports React Router framework and start script signals", async () => {
    const service = makeService({
      "/repos/acme/rr": { default_branch: "main" },
      "/repos/acme/rr/contents?ref=main": listing([
        "package.json",
        "vite.config.ts",
        "react-router.config.ts",
      ]),
      "/repos/acme/rr/contents/package.json?ref=main": filePayload(
        JSON.stringify({
          devDependencies: {
            "@react-router/dev": "*",
            vite: "^8.0.0",
          },
          scripts: { start: "react-router-serve ./build/server/index.js" },
        }),
      ),
    });
    const result = await service.inspectRepo({
      repoUrl: "https://github.com/acme/rr",
      rootDirectory: null,
    });
    expect(result.signals).toEqual({
      hasPackageJson: true,
      vite: true,
      nitro: false,
      reactRouter: true,
      startScript: true,
      entry: null,
    });
    expect(result.template).toBeNull();
    expect(result.templateReason).toContain("No .env.example");
  });

  test("finds a server entry under a root directory", async () => {
    const service = makeService({
      "/repos/acme/mono": { default_branch: "main" },
      "/repos/acme/mono/contents/apps/api?ref=main": listing([
        "package.json",
        "src",
      ]),
      "/repos/acme/mono/contents/apps/api/package.json?ref=main": filePayload(
        JSON.stringify({ scripts: { build: "bun build" } }),
      ),
      "/repos/acme/mono/contents/apps/api/src?ref=main": listing(["server.ts"]),
    });
    const result = await service.inspectRepo({
      repoUrl: "https://github.com/acme/mono",
      rootDirectory: "apps/api",
    });
    expect(result.signals?.entry).toBe("src/server.ts");
    expect(result.signals?.startScript).toBe(false);
    expect(result.signals?.vite).toBe(false);
    expect(result.signals?.nitro).toBe(false);
  });

  test("fails soft for bad input, rate limits and missing roots", async () => {
    const service = makeService({
      "/repos/acme/limited": new Response(
        JSON.stringify({ message: "API rate limit exceeded" }),
        { status: 403 },
      ),
      "/repos/acme/empty": { default_branch: "main" },
      "/repos/acme/empty/contents?ref=main": listing(["README.md"]),
    });
    expect(
      await service.inspectRepo({
        repoUrl: "https://example.com/acme/app",
        rootDirectory: null,
      }),
    ).toMatchObject({
      repo: null,
      signals: null,
      reason: "Use a GitHub URL like https://github.com/owner/repo.",
    });
    expect(
      await service.inspectRepo({
        repoUrl: "https://github.com/acme/limited",
        rootDirectory: null,
      }),
    ).toMatchObject({
      signals: null,
      reason: expect.stringContaining("rate limit"),
    });
    expect(
      await service.inspectRepo({
        repoUrl: "https://github.com/acme/empty",
        rootDirectory: "missing",
      }),
    ).toMatchObject({
      signals: null,
      reason: expect.stringContaining("was not found"),
    });
    const empty = await service.inspectRepo({
      repoUrl: "https://github.com/acme/empty",
      rootDirectory: null,
    });
    expect(empty.signals).toEqual({
      hasPackageJson: false,
      vite: false,
      nitro: false,
      reactRouter: false,
      startScript: false,
      entry: null,
    });
  });
});
