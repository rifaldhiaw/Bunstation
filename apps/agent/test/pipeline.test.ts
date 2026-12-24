import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { DeployQueue } from "../src/services/deploy-queue.ts";
import { EnvVarsService } from "../src/services/env-vars.ts";
import { DeployPipeline } from "../src/deploy/pipeline.ts";
import { LogService } from "../src/services/logs.ts";
import {
  RuntimeLogService,
  type RuntimeLogTarget,
} from "../src/services/runtime-logs.ts";
import { ReleaseService } from "../src/services/releases.ts";
import { EnvTemplateService } from "../src/services/env-templates.ts";
import type { Builder } from "../src/deploy/builder.ts";
import type { RuntimesService } from "../src/services/runtimes.ts";
import { SecretBox } from "../src/lib/secrets.ts";
import { SnapshotsService } from "../src/services/snapshots.ts";
import {
  DirectorySourceFetcher,
  type SourceFetchInput,
  type SourceFetcher,
} from "../src/deploy/source.ts";
import { LocalSupervisor } from "../src/deploy/supervisor.ts";
import { waitFor } from "./helpers.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const VALID_SHA = "a".repeat(40);
const BROKEN_SHA = "b".repeat(40);
const BROKEN_BUILD_SHA = "c".repeat(40);
const SQLITE_SHA = "d".repeat(40);
const PROD_BROKEN_SHA = "e".repeat(40);
const STATIC_SHA = "f".repeat(40);
const ASSETS_SHA = "1".repeat(40);
const PLUGIN_SHA = "2".repeat(40);
const PACKAGED_SHA = "3".repeat(40);
const NITRO_SHA = "4".repeat(40);
const APP_DATA_SHA = "5".repeat(40);
const MULTI_HTML_SHA = "6".repeat(40);
const APP_FILES_SHA = "7".repeat(40);
const PLUGIN_INVALID_SHA = "8".repeat(40);
const SCRIPT_SERVER_SHA = "9".repeat(40);

class ByShaSourceFetcher implements SourceFetcher {
  async fetch(input: SourceFetchInput): Promise<string> {
    const dir =
      input.sha === BROKEN_SHA
        ? join(FIXTURES, "broken")
        : input.sha === BROKEN_BUILD_SHA
          ? join(FIXTURES, "broken-build")
          : input.sha === SQLITE_SHA
            ? join(FIXTURES, "sqlite")
            : input.sha === PROD_BROKEN_SHA
              ? join(FIXTURES, "broken-prod")
              : input.sha === STATIC_SHA
                ? join(FIXTURES, "static-site")
                : input.sha === ASSETS_SHA
                  ? join(FIXTURES, "assets")
                  : input.sha === PLUGIN_SHA
                    ? join(FIXTURES, "plugin")
                    : input.sha === PACKAGED_SHA
                      ? join(FIXTURES, "packaged")
                      : input.sha === NITRO_SHA
                        ? join(FIXTURES, "nitro-site")
                        : input.sha === APP_DATA_SHA
                          ? join(FIXTURES, "app-data")
                          : input.sha === MULTI_HTML_SHA
                            ? join(FIXTURES, "multi-html")
                            : input.sha === APP_FILES_SHA
                              ? join(FIXTURES, "app-files")
                              : input.sha === PLUGIN_INVALID_SHA
                                ? join(FIXTURES, "plugin-invalid")
                                : input.sha === SCRIPT_SERVER_SHA
                                  ? join(FIXTURES, "script-server")
                                  : join(FIXTURES, "hello");
    return new DirectorySourceFetcher(dir).fetch(input);
  }
}

interface Harness {
  db: Database;
  apps: AppService;
  releases: ReleaseService;
  envs: EnvVarsService;
  envTemplates: EnvTemplateService;
  logs: LogService;
  runtimeLogs: RuntimeLogService;
  snapshots: SnapshotsService;
  supervisor: LocalSupervisor;
  pipeline: DeployPipeline;
  queue: DeployQueue;
  dataDir: string;
}

function createHarness(
  fetcher: SourceFetcher,
  options: {
    healthTimeoutMs?: number;
    runtimes?: RuntimesService;
    builder?: Builder;
    outputDirectory?: string | null;
  } = {},
): Harness {
  const dataDir = mkdtempSync(join(process.cwd(), ".data-test-"));
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 24000, portEnd: 24099 });
  const releases = new ReleaseService(db);
  const envs = new EnvVarsService(db, apps, SecretBox.ephemeral());
  const envTemplates = new EnvTemplateService(db, apps);
  const logs = new LogService(db);
  const runtimeLogs = new RuntimeLogService();
  const snapshots = new SnapshotsService(db, apps, dataDir);
  const supervisor = new LocalSupervisor();
  apps.create({
    name: "hello",
    repoUrl: "https://github.com/acme/hello",
    healthPath: "/",
    outputDirectory: options.outputDirectory ?? null,
  });
  const pipeline = new DeployPipeline(
    { db, apps, releases, envs, envTemplates, snapshots, runtimeLogs },
    {
      dataDir,
      bunPath: process.execPath,
      sourceFetcher: fetcher,
      supervisor,
      healthTimeoutMs: options.healthTimeoutMs ?? 5000,
      healthPollMs: 50,
      commandTimeoutMs: 30000,
      runtimes: options.runtimes,
      builder: options.builder,
    },
  );
  const queue = new DeployQueue(db, pipeline, {
    onLog: (deploymentId, line) => logs.append(deploymentId, line),
  });
  return {
    db,
    apps,
    releases,
    envs,
    envTemplates,
    logs,
    runtimeLogs,
    snapshots,
    supervisor,
    pipeline,
    queue,
    dataDir,
  };
}

async function disposeHarness(harness: Harness): Promise<void> {
  await harness.pipeline.shutdown();
  await harness.supervisor.stopAll();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

async function fetchApp(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    env: string | null;
    port: string | null;
    dataDir: string | null;
    cwd: string;
    gitSha: string | null;
    releaseId: string | null;
    custom: string | null;
    bunVersion: string;
  };
}

async function fetchSqlite(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    notes: string[];
    releaseId: string | null;
  };
}

async function addNote(port: number, text: string): Promise<void> {
  const response = await fetch(
    `http://127.0.0.1:${port}/notes?text=${encodeURIComponent(text)}`,
    { method: "POST" },
  );
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

function snapshotNotes(harness: Harness, snapshotId: string): string[] {
  const db = new Database(
    join(harness.dataDir, "apps", "hello", "snapshots", snapshotId, "app.db"),
    { readonly: true },
  );
  try {
    return (
      db.query("SELECT text FROM notes ORDER BY rowid ASC").all() as Array<{
        text: string;
      }>
    ).map((row) => row.text);
  } finally {
    db.close();
  }
}

async function deployRelease(harness: Harness, sha: string): Promise<string> {
  const deployment = harness.queue.enqueue({
    appId: harness.apps.findByName("hello")!.id,
    environment: "staging",
    ref: "refs/heads/main",
    sha,
    trigger: "dashboard",
  });
  expect(await harness.queue.processNext()).toBe(true);
  const live = harness.queue.getDeployment(deployment.id);
  expect(live?.status, live?.error ?? undefined).toBe("live");
  if (!live?.releaseId) throw new Error("Expected a release");
  return live.releaseId;
}

// Fetches a page and then every script/stylesheet it references, resolving
// each URL against the page's URL like a browser does. Catches relative asset
// paths, wrong MIME types and SPA fallbacks returning HTML for missing assets.
async function expectPageAssets(
  base: string,
  path: string,
  marker: string,
): Promise<void> {
  const page = await fetch(new URL(path, base));
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain(marker);
  const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(
    (match) => match[1]!,
  );
  expect(assets.length).toBeGreaterThan(0);
  for (const asset of assets) {
    expect(asset.startsWith("/"), `${path}: ${asset}`).toBe(true);
    const url = new URL(asset, page.url);
    const response = await fetch(url);
    expect(response.status, url.pathname).toBe(200);
    const type = response.headers.get("content-type") ?? "";
    expect(type, url.pathname).not.toContain("text/html");
    expect(type, url.pathname).toContain(
      asset.endsWith(".css") ? "text/css" : "javascript",
    );
  }
}

async function deployStaticRelease(harness: Harness): Promise<string> {
  const deployment = harness.queue.enqueue({
    appId: harness.apps.findByName("hello")!.id,
    environment: "staging",
    ref: "refs/heads/main",
    sha: STATIC_SHA,
    trigger: "dashboard",
  });
  expect(await harness.queue.processNext()).toBe(true);
  const live = harness.queue.getDeployment(deployment.id);
  expect(live?.status).toBe("live");
  if (!live?.releaseId) throw new Error("Expected a release");
  return live.releaseId;
}

function tagStaticRelease(
  harness: Harness,
  releaseId: string,
  marker: string,
): void {
  const release = harness.releases.get(releaseId);
  if (!release) throw new Error("Expected a release row");
  writeFileSync(
    join(release.artifactPath, "index.html"),
    `<!doctype html><title>${marker} ${releaseId}</title>\n`,
  );
}

async function promoteRelease(
  harness: Harness,
  releaseId: string,
  trigger: "promote" | "rollback" = "promote",
  sha = VALID_SHA,
): Promise<void> {
  const deployment = harness.queue.enqueue({
    appId: harness.apps.findByName("hello")!.id,
    environment: "production",
    ref: "refs/heads/main",
    sha,
    trigger,
    releaseId,
  });
  expect(await harness.queue.processNext()).toBe(true);
  expect(harness.queue.getDeployment(deployment.id)?.status).toBe("live");
}

describe("DeployPipeline", () => {
  test("builds a release, runs it locally and injects runtime env", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live).toMatchObject({ status: "live", error: null });
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const release = harness.releases.get(releaseId);
      if (!release) throw new Error("Expected a release row");
      expect(release).toMatchObject({
        gitSha: VALID_SHA,
        gitRef: "refs/heads/main",
        bunVersion: process.versions.bun,
        artifactKind: "source",
      });
      expect(release!.artifactBytes).toBeGreaterThan(0);
      expect(existsSync(release!.artifactPath)).toBe(true);
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        releaseId,
      );
      expect(release!.artifactPath).toBe(join(releaseDir, "app", "server.ts"));
      expect(existsSync(join(releaseDir, "manifest.json"))).toBe(true);

      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      expect(environment.releaseId).toBe(releaseId);
      expect(await fetchApp(environment.port)).toMatchObject({
        env: "staging",
        port: String(environment.port),
        dataDir: join(harness.dataDir, "apps", "hello", "data", "staging"),
        cwd: join(releaseDir, "app"),
        gitSha: VALID_SHA,
        releaseId,
        bunVersion: process.versions.bun,
      });
      const target: RuntimeLogTarget = {
        appId: environment.appId,
        appName: "hello",
        environment: "staging",
      };
      await waitFor(() =>
        harness.runtimeLogs
          .list(target)
          .some((line) => line.includes("fixture listening")),
      );
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs builds on the default runtime and old releases on their own runtime", async () => {
    const bunPath = process.execPath;
    const runtimes = {
      defaultRuntime: () => ({ version: "9.9.9", bunPath }),
      bunPathForVersion: (version: string) =>
        version === "9.9.9" || version === "1.5.0" ? bunPath : null,
    } as unknown as RuntimesService;
    const harness = createHarness(new ByShaSourceFetcher(), { runtimes });
    try {
      const releaseId = await deployRelease(harness, VALID_SHA);
      expect(harness.releases.get(releaseId)?.bunVersion).toBe("9.9.9");
      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(releaseId);
      expect(payload.bunVersion).toBe(process.versions.bun);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs build commands through the builder", async () => {
    const events: string[] = [];
    const builder: Builder = {
      prepareWorkspace: () => {
        events.push("workspace");
      },
      prepareReleaseDir: () => {
        events.push("prepare-release");
      },
      finishReleaseDir: () => {
        events.push("finish-release");
      },
      wrap: (command) => {
        events.push(`wrap:${basename(command[1] ?? "")}`);
        return ["env", "BUILDER_MARK=1", ...command];
      },
      env: () => ({ BUILDER_HOME: "/tmp/builder-home" }),
      describe: () => "fake builder",
    };
    const fetcher: SourceFetcher = {
      async fetch(input) {
        const root = await new ByShaSourceFetcher().fetch(input);
        events.push("fetch");
        return root;
      },
    };
    const harness = createHarness(fetcher, { builder });
    try {
      await deployRelease(harness, PACKAGED_SHA);
      expect(events).toEqual([
        "fetch",
        "workspace",
        "wrap:install",
        "wrap:run",
        "prepare-release",
        "wrap:install",
        "finish-release",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs a packaged app from its release tree with production dependencies", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: PACKAGED_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
      );
      const appDir = join(releaseDir, "app");
      expect(release.artifactPath).toBe(join(appDir, "server.ts"));
      expect(existsSync(join(releaseDir, "app.aot"))).toBe(false);
      expect(existsSync(join(releaseDir, "manifest.json"))).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as { entry: string | null; artifact: string };
      expect(manifest).toMatchObject({ entry: "server.ts", artifact: "entry" });

      const environment = harness.apps.findEnvironment(
        deployment.appId,
        "staging",
      )!;
      const payload = (await (
        await fetch(`http://127.0.0.1:${environment.port}/`)
      ).json()) as {
        dir: string;
        publicDir: string | null;
        appEnv: string | null;
      };
      expect(payload).toEqual({
        dir: appDir,
        publicDir: null,
        appEnv: "staging",
      });
      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain("running bun run build");
      expect(logs).toContain("installing production dependencies");
      expect(logs).toContain(
        "entry: server.ts (run by the shared Bun runtime)",
      );
      expect(logs).not.toContain("compiling app.aot");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("bundles an app into one app.js when artifactMode is bundle", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, { artifactMode: "bundle" });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: PACKAGED_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
      );
      expect(release.artifactPath).toBe(join(releaseDir, "app.js"));
      expect(release.artifactKind).toBe("bundle");
      expect(existsSync(join(releaseDir, "app.js"))).toBe(true);
      expect(existsSync(join(releaseDir, "app"))).toBe(false);
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as {
        entry: string | null;
        artifact: string;
        artifactMode: string;
        artifactKind: string;
      };
      expect(manifest).toMatchObject({
        entry: "server.ts",
        artifact: "bundle",
        artifactMode: "bundle",
        artifactKind: "bundle",
      });
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      const payload = (await (
        await fetch(`http://127.0.0.1:${environment.port}/`)
      ).json()) as {
        dir: string;
        publicDir: string | null;
        appEnv: string | null;
      };
      expect(payload).toEqual({
        dir: releaseDir,
        publicDir: null,
        appEnv: "staging",
      });
      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain("bundling app.js with Bun.build");
      expect(logs).not.toContain("installing production dependencies");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("applies bunfig plugins and HTML imports in bundle mode", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, { artifactMode: "bundle" });
      await deployRelease(harness, PLUGIN_SHA);
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      const page = await fetch(`http://127.0.0.1:${environment.port}/`);
      expect(page.status).toBe(200);
      const href = (await page.text()).match(/href="([^"]*\.css[^"]*)"/)?.[1];
      if (href === undefined) throw new Error("Expected a stylesheet link");
      const css = await fetch(
        new URL(href, `http://127.0.0.1:${environment.port}/`),
      );
      expect(css.status).toBe(200);
      const text = await css.text();
      expect(text).toContain("plugin-ran");
      expect(text).not.toContain("@plugin-marker");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("bundles HTML imports that share a basename under different directories", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, {
        artifactMode: "bundle",
        entry: "src/server/index.ts",
      });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: MULTI_HTML_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
      );
      expect(release.artifactPath).toBe(join(releaseDir, "app.js"));
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      const base = `http://127.0.0.1:${environment.port}`;
      await expectPageAssets(base, "/", "landing-page");
      await expectPageAssets(base, "/app", "app-page");
      await expectPageAssets(base, "/app/login", "app-page");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("serves page assets on nested HTML routes in every artifact mode", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      for (const mode of ["source", "bundle", "aot"] as const) {
        harness.apps.update(appId, {
          artifactMode: mode,
          entry: "src/server/index.ts",
        });
        const deployment = harness.queue.enqueue({
          appId,
          environment: "staging",
          ref: "refs/heads/main",
          sha: MULTI_HTML_SHA,
          trigger: "dashboard",
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live, `${mode}: ${live?.error ?? ""}`).toMatchObject({
          status: "live",
          error: null,
        });
        const environment = harness.apps.findEnvironment(appId, "staging")!;
        const base = `http://127.0.0.1:${environment.port}`;
        await expectPageAssets(base, "/", "landing-page");
        await expectPageAssets(base, "/app", "app-page");
        await expectPageAssets(base, "/app/login", "app-page");
      }
    } finally {
      await disposeHarness(harness);
    }
  });

  test("fails clearly when a bunfig plugin has no default export", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, { artifactMode: "bundle" });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: PLUGIN_INVALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(deployment.id);
      expect(failed?.status).toBe("failed");
      expect(harness.logs.list(deployment.id).join("\n")).toContain(
        "expected a default export with setup",
      );
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs a server app through its package start script", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, {
        startScript: true,
        artifactMode: "bundle",
      });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SCRIPT_SERVER_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      expect(release).toMatchObject({
        artifactKind: "source",
        startScript: true,
      });
      expect(existsSync(release.artifactPath)).toBe(true);
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      const response = await fetch(`http://127.0.0.1:${environment.port}/`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        runner: "start-script",
        bun: true,
        releaseId: release.id,
      });
    } finally {
      await disposeHarness(harness);
    }
  });

  test("detects a plain Vite dist folder after build without an output setting", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: STATIC_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      expect(release.artifactKind).toBe("static");
      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      const base = `http://127.0.0.1:${environment.port}`;
      expect(await (await fetch(`${base}/`)).text()).toContain(
        "static site fixture",
      );
      const fallback = await fetch(`${base}/tryout/hasil/1`);
      expect(fallback.status).toBe(200);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("copies runtime app folders into bundle and AOT releases", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      for (const mode of ["bundle", "aot"] as const) {
        harness.apps.update(appId, { artifactMode: mode });
        const deployment = harness.queue.enqueue({
          appId,
          environment: "staging",
          ref: "refs/heads/main",
          sha: APP_FILES_SHA,
          trigger: "dashboard",
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live, live?.error ?? undefined).toMatchObject({
          status: "live",
          error: null,
        });
        const release = harness.releases.get(live!.releaseId!)!;
        const releaseDir = join(
          harness.dataDir,
          "apps",
          "hello",
          "releases",
          release.id,
        );
        expect(
          existsSync(join(releaseDir, "drizzle", "meta", "_journal.json")),
        ).toBe(true);
        expect(existsSync(join(releaseDir, "templates", "greeting.txt"))).toBe(
          true,
        );
        expect(existsSync(join(releaseDir, "config.json"))).toBe(true);
        const response = await fetch(`http://127.0.0.1:${environment.port}/`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          journal: { version: "7", dialect: "sqlite", entries: [] },
          greeting: "hello templates",
          config: { name: "app-files" },
        });
        const logs = harness.logs.list(deployment.id).join("\n");
        expect(logs).toContain("copied config.json into the release");
        expect(logs).toContain("copied drizzle/ into the release");
        expect(logs).toContain("copied templates/ into the release");
      }
    } finally {
      await disposeHarness(harness);
    }
  });

  test("compiles an AOT program file when artifactMode is aot", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, { artifactMode: "aot" });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: PLUGIN_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
      );
      expect(release.artifactPath).toBe(join(releaseDir, "app.aot"));
      expect(release.artifactKind).toBe("aot");
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as {
        entry: string | null;
        artifact: string;
        artifactMode: string;
        artifactKind: string;
      };
      expect(manifest).toMatchObject({
        entry: "src/server.ts",
        artifact: "app.aot",
        artifactMode: "aot",
        artifactKind: "aot",
      });
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      const page = await fetch(`http://127.0.0.1:${environment.port}/`);
      expect(page.status).toBe(200);
      const href = (await page.text()).match(/href="([^"]*\.css[^"]*)"/)?.[1];
      if (href === undefined) throw new Error("Expected a stylesheet link");
      const css = await fetch(
        new URL(href, `http://127.0.0.1:${environment.port}/`),
      );
      expect(css.status).toBe(200);
      const text = await css.text();
      expect(text).toContain("plugin-ran");
      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain("compiling app.aot with Bun.build (AOT)");
      expect(logs).toContain("using bunfig plugin: ./transform-plugin.ts");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("detects a Nitro build and runs its server with its .output public folder", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: NITRO_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live, live?.error ?? undefined).toMatchObject({
        status: "live",
        error: null,
      });
      const release = harness.releases.get(live!.releaseId!)!;
      const releaseDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
      );
      const outputDir = join(releaseDir, "app", ".output");
      expect(release.artifactPath).toBe(join(outputDir, "server", "index.mjs"));
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as { entry: string | null; artifact: string };
      expect(manifest).toMatchObject({
        entry: ".output/server/index.mjs",
        artifact: "entry",
      });

      const environment = harness.apps.findEnvironment(
        deployment.appId,
        "staging",
      )!;
      const base = `http://127.0.0.1:${environment.port}`;
      const api = await fetch(`${base}/api/hello`);
      expect(api.status).toBe(200);
      expect(await api.json()).toMatchObject({
        ssr: true,
        releaseId: release.id,
        publicDir: join(outputDir, "public"),
        bunVersion: process.versions.bun,
      });
      const page = await fetch(`${base}/`);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toContain("nitro fixture");
      const asset = await fetch(`${base}/assets/app.js`);
      expect(await asset.text()).toContain("nitro fixture asset");
      const spa = await fetch(`${base}/some/route`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("nitro fixture");

      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain(
        "entry: .output/server/index.mjs (run by the shared Bun runtime)",
      );
      expect(logs).not.toContain("compiling app.aot");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs the app from its release tree so files beside the code resolve", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: ASSETS_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live).toMatchObject({ status: "live", error: null });
      const release = harness.releases.get(live!.releaseId!)!;
      const appDir = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        release.id,
        "app",
      );
      expect(existsSync(join(appDir, "public", "greeting.txt"))).toBe(true);
      expect(existsSync(join(appDir, "data-files", "note.txt"))).toBe(true);

      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      const greeting = await fetch(
        `http://127.0.0.1:${environment.port}/greeting`,
      );
      expect(greeting.status).toBe(200);
      expect(await greeting.text()).toBe("halo dari public\n");
      const note = await fetch(`http://127.0.0.1:${environment.port}/note`);
      expect(note.status).toBe(200);
      expect(await note.text()).toBe("catatan\n");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("maps a release data/ directory to DATA_DIR for relative database paths", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const staging = harness.apps.findEnvironment(appId, "staging")!;
      const stagingData = join(
        harness.dataDir,
        "apps",
        "hello",
        "data",
        "staging",
      );

      const firstId = await deployRelease(harness, APP_DATA_SHA);
      const firstApp = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        firstId,
        "app",
      );
      expect(readlinkSync(join(firstApp, "data"))).toBe(stagingData);
      expect(existsSync(join(stagingData, "app.db"))).toBe(true);
      expect(readFileSync(join(stagingData, "seed.txt"), "utf8")).toBe(
        "seed data\n",
      );
      const template = harness.envTemplates.get(appId);
      expect(template).toMatchObject({
        file: ".env.example",
        gitSha: APP_DATA_SHA,
      });
      expect(template?.keys).toEqual([
        {
          key: "BETTER_AUTH_SECRET",
          defaultValue: "replace-with-a-random-secret-at-least-32-characters",
          optional: false,
        },
        {
          key: "BETTER_AUTH_URL",
          defaultValue: "http://localhost:3000",
          optional: false,
        },
        {
          key: "DATABASE_PATH",
          defaultValue: "./data/app.db",
          optional: true,
        },
      ]);
      await addNote(staging.port, "before redeploy");
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before redeploy",
      ]);

      const secondId = await deployRelease(harness, APP_DATA_SHA);
      expect(secondId).not.toBe(firstId);
      const secondApp = join(
        harness.dataDir,
        "apps",
        "hello",
        "releases",
        secondId,
        "app",
      );
      expect(readlinkSync(join(secondApp, "data"))).toBe(stagingData);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before redeploy",
      ]);
      await addNote(staging.port, "after redeploy");
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before redeploy",
        "after redeploy",
      ]);

      const snapshot = harness.snapshots.create(appId, {
        reason: "manual",
        environment: "staging",
      });
      expect(snapshot.files.map((file) => file.path)).toEqual(["app.db"]);

      await promoteRelease(harness, secondId, "promote", APP_DATA_SHA);
      const production = harness.apps.findEnvironment(appId, "production")!;
      const productionData = join(
        harness.dataDir,
        "apps",
        "hello",
        "data",
        "production",
      );
      expect(readlinkSync(join(secondApp, "data"))).toBe(productionData);
      expect((await fetchSqlite(production.port)).notes).toEqual([]);
      await addNote(production.port, "in production");
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "in production",
      ]);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before redeploy",
        "after redeploy",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("scans .env.example on deploy and hints missing env vars", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const app = harness.apps.findByName("hello")!;
      const deployment = harness.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: APP_DATA_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live?.status, live?.error ?? undefined).toBe("live");
      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain(
        "env template: .env.example suggests BETTER_AUTH_SECRET, BETTER_AUTH_URL (optional: DATABASE_PATH)",
      );
      expect(logs).toContain(
        "env check: missing BETTER_AUTH_SECRET, BETTER_AUTH_URL on staging",
      );

      harness.envs.replace(app.id, "staging", {
        vars: [
          { key: "BETTER_AUTH_SECRET", value: "s".repeat(32) },
          { key: "BETTER_AUTH_URL", value: "https://hello.example.com" },
        ],
      });
      const second = harness.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: APP_DATA_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const secondLive = harness.queue.getDeployment(second.id);
      expect(secondLive?.status, secondLive?.error ?? undefined).toBe("live");
      const secondLogs = harness.logs.list(second.id).join("\n");
      expect(secondLogs).toContain("env template: .env.example suggests");
      expect(secondLogs).not.toContain("env check: missing");
    } finally {
      await disposeHarness(harness);
    }

    const failing = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 500,
    });
    try {
      const app = failing.apps.findByName("hello")!;
      failing.apps.update(app.id, { healthPath: "/nope" });
      const deployment = failing.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: APP_DATA_SHA,
        trigger: "api",
      });
      expect(await failing.queue.processNext()).toBe(true);
      const failed = failing.queue.getDeployment(deployment.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain(
        "Hint: Missing env vars from the template: BETTER_AUTH_SECRET, BETTER_AUTH_URL",
      );
      expect(failing.logs.list(deployment.id).join("\n")).toContain(
        "hint: Missing env vars from the template",
      );
    } finally {
      await disposeHarness(failing);
    }
  });

  test("applies the app's bunfig serve.static plugins at runtime", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      await deployRelease(harness, PLUGIN_SHA);
      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      const page = await fetch(`http://127.0.0.1:${environment.port}/`);
      expect(page.status).toBe(200);
      const href = (await page.text()).match(/href="([^"]*\.css[^"]*)"/)?.[1];
      if (href === undefined) throw new Error("Expected a stylesheet link");
      const css = await fetch(
        new URL(href, `http://127.0.0.1:${environment.port}/`),
      );
      expect(css.status).toBe(200);
      const text = await css.text();
      expect(text).toContain("plugin-ran");
      expect(text).not.toContain("@plugin-marker");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps the previous release live when a deploy fails", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const firstReleaseId = await deployRelease(harness, VALID_SHA);
      const appId = harness.apps.findByName("hello")!.id;
      const environment = harness.apps.findEnvironment(appId, "staging")!;

      const broken = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: BROKEN_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(broken.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(harness.apps.findEnvironment(appId, "staging")?.releaseId).toBe(
        firstReleaseId,
      );
      expect(harness.releases.listByApp(appId)).toHaveLength(1);
      expect((await fetchApp(environment.port)).releaseId).toBe(firstReleaseId);

      const brokenBuild = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: BROKEN_BUILD_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failedBuild = harness.queue.getDeployment(brokenBuild.id);
      expect(failedBuild?.status).toBe("failed");
      expect(failedBuild?.error).toContain(
        "bun run build failed with exit code 1",
      );
      expect(harness.releases.listByApp(appId)).toHaveLength(1);
      expect((await fetchApp(environment.port)).releaseId).toBe(firstReleaseId);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("promotes a release to production without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const releaseId = await deployRelease(harness, VALID_SHA);
      await promoteRelease(harness, releaseId);
      const appId = harness.apps.findByName("hello")!.id;
      expect(harness.releases.listByApp(appId)).toHaveLength(1);
      const production = harness.apps.findEnvironment(appId, "production")!;
      expect(production.releaseId).toBe(releaseId);
      const payload = await fetchApp(production.port);
      expect(payload).toMatchObject({
        env: "production",
        releaseId,
        port: String(production.port + 20000),
      });
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "green",
        greenReleaseId: releaseId,
        blueReleaseId: null,
      });
    } finally {
      await disposeHarness(harness);
    }
  });

  test("applies env changes to a live environment without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      expect(await harness.pipeline.applyEnvChange(appId, "production")).toBe(
        false,
      );
      const releaseId = await deployRelease(harness, VALID_SHA);
      const environment = harness.apps.findEnvironment(appId, "staging")!;
      harness.envs.replace(appId, "staging", {
        vars: [{ key: "CUSTOM_KEY", value: "from-env" }],
      });
      expect(await harness.pipeline.applyEnvChange(appId, "staging")).toBe(
        true,
      );
      const after = await fetchApp(environment.port);
      expect(after).toMatchObject({ custom: "from-env", releaseId });
      expect(harness.apps.findEnvironment(appId, "staging")?.releaseId).toBe(
        releaseId,
      );
      expect(harness.releases.listByApp(appId)).toHaveLength(1);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("isolates environment data and snapshots SQLite before switches", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const staging = harness.apps.findEnvironment(appId, "staging")!;
      const production = harness.apps.findEnvironment(appId, "production")!;

      const firstReleaseId = await deployRelease(harness, SQLITE_SHA);
      expect(harness.snapshots.list(appId)).toHaveLength(1);
      expect(harness.snapshots.list(appId)[0]).toMatchObject({
        reason: "pre-staging",
        environment: "staging",
        files: [],
      });
      await addNote(staging.port, "before promote");
      await promoteRelease(harness, firstReleaseId, "promote", SQLITE_SHA);
      expect(harness.snapshots.list(appId)).toHaveLength(2);
      expect(harness.snapshots.list(appId)[0]).toMatchObject({
        reason: "pre-production",
        environment: "production",
        files: [],
      });
      await addNote(production.port, "after promote");
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before promote",
      ]);

      const secondReleaseId = await deployRelease(harness, SQLITE_SHA);
      expect(secondReleaseId).not.toBe(firstReleaseId);
      await addNote(staging.port, "after staging deploy");
      await promoteRelease(harness, secondReleaseId, "promote", SQLITE_SHA);

      const snapshots = harness.snapshots.list(appId);
      expect(snapshots).toHaveLength(4);
      expect(snapshots[0]).toMatchObject({
        environment: "production",
        reason: "pre-production",
        releaseId: firstReleaseId,
      });
      expect(snapshotNotes(harness, snapshots[0]!.id)).toEqual([
        "after promote",
      ]);
      expect(snapshots[1]).toMatchObject({
        environment: "staging",
        reason: "pre-staging",
      });
      expect(snapshotNotes(harness, snapshots[1]!.id)).toEqual([
        "before promote",
      ]);
      expect((await fetchSqlite(production.port)).releaseId).toBe(
        secondReleaseId,
      );
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "after promote",
      ]);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before promote",
        "after staging deploy",
      ]);
      for (const environment of ["staging", "production"]) {
        expect(
          existsSync(
            join(
              harness.dataDir,
              "apps",
              "hello",
              "data",
              environment,
              "app.db",
            ),
          ),
        ).toBe(true);
      }
    } finally {
      await disposeHarness(harness);
    }
  });

  test("restores a snapshot, replacing SQLite data and restarting the app", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const staging = harness.apps.findEnvironment(appId, "staging")!;
      const releaseId = await deployRelease(harness, SQLITE_SHA);
      await addNote(staging.port, "kept");
      const snapshot = harness.snapshots.create(appId, {
        reason: "manual",
        environment: "staging",
      });
      await addNote(staging.port, "dropped");

      const result = await harness.pipeline.restoreSnapshot(appId, snapshot.id);
      expect(result.restarted).toEqual(["staging"]);
      expect(result.preRestoreSnapshot).toMatchObject({
        reason: "pre-restore",
        environment: "staging",
        releaseId,
      });
      expect(snapshotNotes(harness, result.preRestoreSnapshot!.id)).toEqual([
        "kept",
        "dropped",
      ]);
      const after = await fetchSqlite(staging.port);
      expect(after).toMatchObject({ notes: ["kept"], releaseId });
      expect(harness.apps.findEnvironment(appId, "staging")?.releaseId).toBe(
        releaseId,
      );
    } finally {
      await disposeHarness(harness);
    }
  });

  test("refuses production restores until the snapshot's release is live", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const production = harness.apps.findEnvironment(appId, "production")!;
      const first = await deployRelease(harness, SQLITE_SHA);
      await promoteRelease(harness, first, "promote", SQLITE_SHA);
      const second = await deployRelease(harness, SQLITE_SHA);
      await promoteRelease(harness, second, "promote", SQLITE_SHA);
      const snapshot = harness.snapshots
        .list(appId)
        .find(
          (candidate) =>
            candidate.reason === "pre-production" &&
            candidate.releaseId === first,
        )!;
      await expect(
        harness.pipeline.restoreSnapshot(appId, snapshot.id),
      ).rejects.toMatchObject({
        status: 409,
        code: "RESTORE_RELEASE_MISMATCH",
      });
      await promoteRelease(harness, first, "rollback", SQLITE_SHA);
      const result = await harness.pipeline.restoreSnapshot(appId, snapshot.id);
      expect(result.restarted).toEqual(["production"]);
      expect(harness.apps.findEnvironment(appId, "production")?.releaseId).toBe(
        first,
      );
      expect((await fetchSqlite(production.port)).releaseId).toBe(first);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps production live when the pre-production snapshot fails", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const production = harness.apps.findEnvironment(appId, "production")!;
      const first = await deployRelease(harness, SQLITE_SHA);
      await promoteRelease(harness, first, "promote", SQLITE_SHA);
      writeFileSync(
        join(
          harness.dataDir,
          "apps",
          "hello",
          "data",
          "production",
          "broken.db",
        ),
        "this is not a database",
      );
      const second = await deployRelease(harness, SQLITE_SHA);
      const promote = harness.queue.enqueue({
        appId,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId: second,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(promote.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("broken.db");
      expect(harness.apps.findEnvironment(appId, "production")?.releaseId).toBe(
        first,
      );
      expect((await fetchSqlite(production.port)).releaseId).toBe(first);
      expect(
        harness.snapshots
          .list(appId)
          .filter((snapshot) => snapshot.reason === "pre-production"),
      ).toHaveLength(1);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("flips production between blue and green, rolls back and restores the front door", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const production = harness.apps.findEnvironment(appId, "production")!;
      const first = await deployRelease(harness, VALID_SHA);
      await promoteRelease(harness, first);
      expect((await fetchApp(production.port)).releaseId).toBe(first);
      expect((await fetchApp(production.port)).port).toBe(
        String(production.port + 20000),
      );
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "green",
        greenReleaseId: first,
        blueReleaseId: null,
      });
      const second = await deployRelease(harness, VALID_SHA);
      await promoteRelease(harness, second);
      expect((await fetchApp(production.port)).port).toBe(
        String(production.port + 10000),
      );
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "blue",
        blueReleaseId: second,
        greenReleaseId: null,
      });
      await promoteRelease(harness, first, "rollback");
      const rollbackPayload = await fetchApp(production.port);
      expect(rollbackPayload.releaseId).toBe(first);
      expect(rollbackPayload.port).toBe(String(production.port + 20000));

      await harness.pipeline.shutdown();
      await expect(fetchApp(production.port)).rejects.toThrow();
      harness.pipeline.restoreFrontDoors();
      expect((await fetchApp(production.port)).releaseId).toBe(first);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("restarts production with updated env on the idle colour and swaps over", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const production = harness.apps.findEnvironment(appId, "production")!;
      const releaseId = await deployRelease(harness, VALID_SHA);
      await promoteRelease(harness, releaseId);
      expect((await fetchApp(production.port)).custom).toBeNull();
      harness.envs.replace(appId, "production", {
        vars: [{ key: "CUSTOM_KEY", value: "prod-env" }],
      });
      expect(await harness.pipeline.applyEnvChange(appId, "production")).toBe(
        true,
      );
      const payload = await fetchApp(production.port);
      expect(payload).toMatchObject({
        custom: "prod-env",
        releaseId,
        port: String(production.port + 10000),
      });
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "blue",
        blueReleaseId: releaseId,
        greenReleaseId: null,
      });
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps the old colour serving when the new production colour fails health", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const production = harness.apps.findEnvironment(appId, "production")!;
      const first = await deployRelease(harness, VALID_SHA);
      await promoteRelease(harness, first);
      const second = await deployRelease(harness, PROD_BROKEN_SHA);
      const promote = harness.queue.enqueue({
        appId,
        environment: "production",
        ref: "refs/heads/main",
        sha: PROD_BROKEN_SHA,
        trigger: "promote",
        releaseId: second,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(promote.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "green",
        releaseId: first,
        blueReleaseId: null,
      });
      expect((await fetchApp(production.port)).releaseId).toBe(first);
      await expect(fetchApp(production.port + 10000)).rejects.toThrow();
    } finally {
      await disposeHarness(harness);
    }
  });

  test("builds a package build script and serves the output directory as a static site", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      outputDirectory: "dist",
    });
    try {
      const appId = harness.apps.findByName("hello")!.id;
      harness.apps.update(appId, { artifactMode: "aot" });
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: STATIC_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live?.status).toBe("live");
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const release = harness.releases.get(releaseId);
      if (!release) throw new Error("Expected a release row");
      const releaseDir = dirname(release.artifactPath);
      expect(release.artifactPath).toBe(join(releaseDir, "public"));
      expect(release.artifactKind).toBe("static");
      expect(existsSync(join(releaseDir, "app.aot"))).toBe(false);
      expect(existsSync(join(releaseDir, "public", "index.html"))).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as {
        entry: string | null;
        outputDirectory: string | null;
        artifact: string | null;
        artifactMode: string;
      };
      expect(manifest).toMatchObject({
        entry: null,
        outputDirectory: "dist",
        artifact: "public",
        artifactMode: "source",
      });

      const environment = harness.apps.findEnvironment(
        harness.apps.findByName("hello")!.id,
        "staging",
      )!;
      const base = `http://127.0.0.1:${environment.port}`;
      const index = await fetch(`${base}/`);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await index.text()).toContain("static site fixture");
      const spa = await fetch(`${base}/tryout/hasil/1`);
      expect(spa.status).toBe(200);
      const asset = await fetch(`${base}/assets/app.js`);
      expect(asset.headers.get("content-type")).toContain("javascript");
      expect(await asset.text()).toContain("bunstation static fixture");
      expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
      expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain("running bun run build");
      expect(logs).toContain("copied build output dist to public/");
      expect(logs).toContain("static site: served by the agent from public/");
      expect(logs).not.toContain("compiling app.aot");
      expect(logs).not.toContain("LOCAL SUPERVISOR: started");

      harness.envs.replace(environment.appId, "staging", {
        vars: [{ key: "CUSTOM_KEY", value: "staged" }],
      });
      expect(
        await harness.pipeline.applyEnvChange(environment.appId, "staging"),
      ).toBe(false);
      expect(await (await fetch(`${base}/`)).text()).toContain(
        "static site fixture",
      );
    } finally {
      await disposeHarness(harness);
    }
  });

  test("promotes and rolls back a static site without starting processes", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      outputDirectory: "dist",
    });
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const staging = harness.apps.findEnvironment(appId, "staging")!;
      const production = harness.apps.findEnvironment(appId, "production")!;

      const first = await deployStaticRelease(harness);
      tagStaticRelease(harness, first, "first");
      await promoteRelease(harness, first);
      expect(
        await (await fetch(`http://127.0.0.1:${production.port}/`)).text(),
      ).toContain("first");
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "green",
        releaseId: first,
        blueReleaseId: null,
        greenReleaseId: first,
      });

      const second = await deployStaticRelease(harness);
      tagStaticRelease(harness, second, "second");
      expect(
        await (await fetch(`http://127.0.0.1:${staging.port}/`)).text(),
      ).toContain("second");
      await promoteRelease(harness, second);
      expect(
        await (await fetch(`http://127.0.0.1:${production.port}/`)).text(),
      ).toContain("second");
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "blue",
        releaseId: second,
        blueReleaseId: second,
        greenReleaseId: null,
      });

      await promoteRelease(harness, first, "rollback");
      expect(
        await (await fetch(`http://127.0.0.1:${production.port}/`)).text(),
      ).toContain("first");

      const third = await deployStaticRelease(harness);
      tagStaticRelease(harness, third, "third");
      const thirdRelease = harness.releases.get(third);
      if (!thirdRelease) throw new Error("Expected a release row");
      rmSync(join(thirdRelease.artifactPath, "index.html"));
      const failedPromote = harness.queue.enqueue({
        appId,
        environment: "production",
        ref: "refs/heads/main",
        sha: STATIC_SHA,
        trigger: "promote",
        releaseId: third,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(failedPromote.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(harness.apps.findEnvironment(appId, "production")).toMatchObject({
        activeColor: "green",
        releaseId: first,
      });
      expect(
        await (await fetch(`http://127.0.0.1:${production.port}/`)).text(),
      ).toContain("first");
      expect(harness.logs.list(failedPromote.id).join("\n")).toContain(
        "kept release",
      );

      const fourth = await deployStaticRelease(harness);
      tagStaticRelease(harness, fourth, "fourth");
      for (const deployment of harness.queue.listDeployments({ appId })) {
        const logs = harness.logs.list(deployment.id).join("\n");
        expect(logs).not.toContain("LOCAL SUPERVISOR: started");
        expect(logs).not.toContain("compiling app.aot");
      }

      await harness.pipeline.shutdown();
      await expect(
        fetch(`http://127.0.0.1:${production.port}/`),
      ).rejects.toThrow();
      await expect(
        fetch(`http://127.0.0.1:${staging.port}/`),
      ).rejects.toThrow();
      harness.pipeline.restoreFrontDoors();
      expect(
        await (await fetch(`http://127.0.0.1:${production.port}/`)).text(),
      ).toContain("first");
      expect(
        await (await fetch(`http://127.0.0.1:${staging.port}/`)).text(),
      ).toContain("fourth");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("fails a static deploy when the site has no index.html", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      outputDirectory: "dist/assets",
      healthTimeoutMs: 700,
    });
    try {
      const appId = harness.apps.findByName("hello")!.id;
      const deployment = harness.queue.enqueue({
        appId,
        environment: "staging",
        ref: "refs/heads/main",
        sha: STATIC_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(deployment.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(harness.releases.listByApp(appId)).toHaveLength(0);
      const staging = harness.apps.findEnvironment(appId, "staging")!;
      await expect(
        fetch(`http://127.0.0.1:${staging.port}/`),
      ).rejects.toThrow();
    } finally {
      await disposeHarness(harness);
    }
  });

  test("fails a deploy when the build output directory is missing", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      outputDirectory: "nope",
    });
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.apps.findByName("hello")!.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: STATIC_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(deployment.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain(
        "Build output directory 'nope' was not found after the build",
      );
      expect(
        harness.releases.listByApp(harness.apps.findByName("hello")!.id),
      ).toHaveLength(0);
    } finally {
      await disposeHarness(harness);
    }
  });
});
