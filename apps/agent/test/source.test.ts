import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "@bunstation/shared";
import {
  DirectorySourceFetcher,
  GitHubSourceFetcher,
} from "../src/deploy/source.ts";

const SHA = "a".repeat(40);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-source-"));
  tempDirs.push(dir);
  return dir;
}

function makeApp(repoUrl = "https://github.com/acme/api"): App {
  return {
    id: "app-id",
    name: "api",
    repoUrl,
    rootDirectory: null,
    entry: null,
    outputDirectory: null,
    healthPath: "/",
    stagingBranch: "main",
    artifactMode: "source",
    deployMode: "push",
    startScript: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("DirectorySourceFetcher", () => {
  test("copies a local directory, skipping node_modules", async () => {
    const source = makeTempDir();
    const workDir = makeTempDir();
    mkdirSync(join(source, "src"), { recursive: true });
    mkdirSync(join(source, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(source, "src", "server.ts"), "console.log('hi');\n");
    writeFileSync(join(source, "node_modules", "pkg", "index.js"), "\n");
    const fetcher = new DirectorySourceFetcher(source);
    const root = await fetcher.fetch({
      app: makeApp(),
      ref: "refs/heads/main",
      sha: SHA,
      workDir,
      log: () => {},
      signal: new AbortController().signal,
    });
    expect(root).toBe(join(workDir, "source"));
    expect(existsSync(join(root, "src", "server.ts"))).toBe(true);
    expect(existsSync(join(root, "node_modules"))).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      fetcher.fetch({
        app: makeApp(),
        ref: "refs/heads/main",
        sha: SHA,
        workDir: makeTempDir(),
        log: () => {},
        signal: aborted.signal,
      }),
    ).rejects.toThrow("Source fetch aborted");
  });
});

describe("GitHubSourceFetcher", () => {
  test("downloads, extracts and strips the top-level folder", async () => {
    const archive = await new Bun.Archive(
      {
        "acme-api-1234567/server.ts": "console.log('hi');\n",
        "acme-api-1234567/lib/util.ts": "export const x = 1;\n",
      },
      { format: "zip" },
    ).bytes();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get("authorization") !== "Bearer test-token") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.pathname !== `/repos/acme/api/zipball/${SHA}`) {
          return new Response("not found", { status: 404 });
        }
        return new Response(archive);
      },
    });
    try {
      const workDir = makeTempDir();
      const fetcher = new GitHubSourceFetcher({
        token: "test-token",
        baseUrl: server.url.origin,
        apiBaseUrl: server.url.origin,
      });
      const root = await fetcher.fetch({
        app: makeApp(),
        ref: "refs/heads/main",
        sha: SHA,
        workDir,
        log: () => {},
        signal: new AbortController().signal,
      });
      expect(root).toBe(join(workDir, "extracted", "acme-api-1234567"));
      expect(existsSync(join(root, "lib", "util.ts"))).toBe(true);
      await expect(
        fetcher.fetch({
          app: makeApp("https://github.com/acme/missing"),
          ref: "refs/heads/main",
          sha: SHA,
          workDir: makeTempDir(),
          log: () => {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("GitHub source fetch failed: 404");
    } finally {
      await server.stop(true);
    }
  });

  test("fetches public repos from codeload and token providers through the zipball API", async () => {
    const archive = await new Bun.Archive(
      { "acme-api-1234567/server.ts": "console.log('hi');\n" },
      { format: "zip" },
    ).bytes();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === `/acme/api/zip/${SHA}`) {
          if (request.headers.get("authorization") !== null) {
            return new Response("unexpected auth", { status: 400 });
          }
          return new Response(archive);
        }
        if (url.pathname !== `/repos/acme/api/zipball/${SHA}`) {
          return new Response("not found", { status: 404 });
        }
        if (request.headers.get("authorization") !== "Bearer fresh-token") {
          return new Response("not found", { status: 404 });
        }
        return new Response(archive);
      },
    });
    try {
      let token: string | null = null;
      const fetcher = new GitHubSourceFetcher({
        token: () => token,
        baseUrl: server.url.origin,
        apiBaseUrl: server.url.origin,
      });
      const input = {
        app: makeApp(),
        ref: "refs/heads/main",
        sha: SHA,
        log: () => {},
        signal: new AbortController().signal,
      };
      expect(
        await fetcher.fetch({ ...input, workDir: makeTempDir() }),
      ).toContain("acme-api-1234567");
      token = "fresh-token";
      const workDir = makeTempDir();
      expect(await fetcher.fetch({ ...input, workDir })).toBe(
        join(workDir, "extracted", "acme-api-1234567"),
      );
    } finally {
      await server.stop(true);
    }
  });
});
