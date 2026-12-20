import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import type { AppWithEnvironments } from "@bunstation/shared";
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
const TYPE_ERROR_SHA = "c".repeat(40);
const SQLITE_SHA = "d".repeat(40);
const PROD_BROKEN_SHA = "e".repeat(40);
const STATIC_SHA = "f".repeat(40);

class ByShaSourceFetcher implements SourceFetcher {
  async fetch(input: SourceFetchInput): Promise<string> {
    const dir =
      input.sha === BROKEN_SHA
        ? join(FIXTURES, "broken")
        : input.sha === TYPE_ERROR_SHA
          ? join(FIXTURES, "type-error")
          : input.sha === SQLITE_SHA
            ? join(FIXTURES, "sqlite")
            : input.sha === PROD_BROKEN_SHA
              ? join(FIXTURES, "broken-prod")
              : input.sha === STATIC_SHA
                ? join(FIXTURES, "static-site")
                : join(FIXTURES, "hello");
    return new DirectorySourceFetcher(dir).fetch(input);
  }
}

interface Harness {
  db: Database;
  apps: AppService;
  releases: ReleaseService;
  envs: EnvVarsService;
  logs: LogService;
  runtimeLogs: RuntimeLogService;
  snapshots: SnapshotsService;
  supervisor: LocalSupervisor;
  pipeline: DeployPipeline;
  queue: DeployQueue;
  app: AppWithEnvironments;
  dataDir: string;
}

function createHarness(
  fetcher: SourceFetcher,
  options: {
    healthTimeoutMs?: number;
    snapshotRetention?: number;
    releaseRetention?: number;
    runtimes?: RuntimesService;
    builder?: Builder;
    outputDirectory?: string | null;
  } = {},
): Harness {
  const dataDir = mkdtempSync(join(process.cwd(), ".data-test-"));
  const db = openDatabase(":memory:");
  const apps = new AppService(db, {
    portStart: 24000,
    portEnd: 24099,
  });
  const releases = new ReleaseService(db);
  const envs = new EnvVarsService(db, apps, SecretBox.ephemeral());
  const logs = new LogService(db);
  const runtimeLogs = new RuntimeLogService();
  const snapshots = new SnapshotsService(db, apps, dataDir, {
    retention: options.snapshotRetention,
  });
  const supervisor = new LocalSupervisor();
  const app = apps.create({
    name: "hello",
    repoUrl: "https://github.com/acme/hello",
    healthPath: "/",
    outputDirectory: options.outputDirectory ?? null,
  });
  const pipeline = new DeployPipeline(
    { db, apps, releases, envs, snapshots, runtimeLogs },
    {
      dataDir,
      bunPath: process.execPath,
      sourceFetcher: fetcher,
      supervisor,
      healthTimeoutMs: options.healthTimeoutMs ?? 5000,
      healthPollMs: 50,
      commandTimeoutMs: 30000,
      releaseRetention: options.releaseRetention,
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
    logs,
    runtimeLogs,
    snapshots,
    supervisor,
    pipeline,
    queue,
    app,
    dataDir,
  };
}

async function disposeHarness(harness: Harness): Promise<void> {
  await harness.pipeline.shutdown();
  await harness.supervisor.stopAll();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

interface AppPayload {
  app: string | null;
  env: string | null;
  host: string | null;
  port: string | null;
  dataDir: string | null;
  gitSha: string | null;
  releaseId: string | null;
  custom: string | null;
  bunVersion: string;
}

async function fetchApp(port: number): Promise<AppPayload> {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  expect(response.status).toBe(200);
  return (await response.json()) as AppPayload;
}

interface SqlitePayload {
  notes: string[];
  releaseId: string | null;
}

async function fetchSqlite(port: number): Promise<SqlitePayload> {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  expect(response.status).toBe(200);
  return (await response.json()) as SqlitePayload;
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
    const rows = db
      .query("SELECT text FROM notes ORDER BY rowid ASC")
      .all() as Array<{ text: string }>;
    return rows.map((row) => row.text);
  } finally {
    db.close();
  }
}

describe("DeployPipeline", () => {
  test("builds a release, runs it locally and injects runtime env", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });

      expect(await harness.queue.processNext()).toBe(true);

      const live = harness.queue.getDeployment(deployment.id);
      expect(live?.status).toBe("live");
      expect(live?.error).toBeNull();
      expect(live?.releaseId).not.toBeNull();

      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const release = harness.releases.get(releaseId);
      expect(release).not.toBeNull();
      if (!release) throw new Error("Expected a release row");

      expect(release.gitSha).toBe(VALID_SHA);
      expect(release.gitRef).toBe("refs/heads/main");
      expect(release.bunVersion).toBe(process.versions.bun);
      expect(release.artifactBytes).toBeGreaterThan(0);
      expect(release.artifactPath).toBe(
        join(
          harness.dataDir,
          "apps",
          "hello",
          "releases",
          release.id,
          "app.aot",
        ),
      );
      expect(existsSync(release.artifactPath)).toBe(true);
      expect(
        existsSync(join(dirname(release.artifactPath), "manifest.json")),
      ).toBe(true);
      expect(
        existsSync(
          join(harness.dataDir, "apps", "hello", "builds", deployment.id),
        ),
      ).toBe(false);

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      expect(environment?.releaseId).toBe(release.id);
      if (!environment) throw new Error("Expected an environment");

      const payload = await fetchApp(environment.port);
      expect(payload.app).toBe("hello");
      expect(payload.env).toBe("staging");
      expect(payload.host).toBe("127.0.0.1");
      expect(payload.port).toBe(String(environment.port));
      expect(payload.dataDir).toBe(
        join(harness.dataDir, "apps", "hello", "data", "staging"),
      );
      expect(payload.gitSha).toBe(VALID_SHA);
      expect(payload.releaseId).toBe(release.id);
      expect(payload.bunVersion).toBe(process.versions.bun);

      const target: RuntimeLogTarget = {
        appId: harness.app.id,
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

  test("builds new releases on the default runtime and runs old ones on theirs", async () => {
    const bunPath = process.execPath;
    const runtimes = {
      defaultRuntime: () => ({ version: "9.9.9", bunPath }),
      bunPathForVersion: (version: string) =>
        version === "9.9.9" || version === "1.5.0" ? bunPath : null,
    } as unknown as RuntimesService;
    const harness = createHarness(new ByShaSourceFetcher(), { runtimes });
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      expect(live?.status).toBe("live");
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const release = harness.releases.get(releaseId);
      expect(release?.bunVersion).toBe("9.9.9");
      expect(release?.gitSha).toBe(VALID_SHA);
      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");
      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(releaseId);
      expect(payload.bunVersion).toBe(process.versions.bun);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs build commands through the builder and hands the release back to root", async () => {
    const events: string[] = [];
    const builder: Builder = {
      prepareWorkspace: (dir) => {
        events.push(
          `workspace:${dir.endsWith("/builds/" + dir.split("/").at(-1))}`,
        );
      },
      prepareReleaseDir: () => {
        events.push("prepare-release");
      },
      finishReleaseDir: () => {
        events.push("finish-release");
      },
      wrap: (command) => {
        events.push(`wrap:${command[1] ?? ""}`);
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
      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(deployment.id)?.status).toBe("live");
      expect(events).toEqual([
        "fetch",
        "workspace:true",
        "prepare-release",
        "wrap:compile",
        "finish-release",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("rolls back to the previous release when health fails", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const first = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstLive = harness.queue.getDeployment(first.id);
      expect(firstLive?.status).toBe("live");
      const firstReleaseId = firstLive?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const second = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: BROKEN_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);

      const failed = harness.queue.getDeployment(second.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(failed?.releaseId).toBeNull();
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(firstReleaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);

      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(firstReleaseId);
      expect(payload.gitSha).toBe(VALID_SHA);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps the previous release live when a build fails type checking", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const first = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstLive = harness.queue.getDeployment(first.id);
      const firstReleaseId = firstLive?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const second = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: TYPE_ERROR_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);

      const failed = harness.queue.getDeployment(second.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("bun compile failed with exit code 1");
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(firstReleaseId);

      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(firstReleaseId);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("promotes a release to production without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const stagingDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const stagingLive = harness.queue.getDeployment(stagingDeploy.id);
      const releaseId = stagingLive?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);

      const stagingEnvironment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      const productionEnvironment = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!stagingEnvironment || !productionEnvironment) {
        throw new Error("Expected environments");
      }

      const promoted = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "promote",
        releaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);

      const promotedLive = harness.queue.getDeployment(promoted.id);
      expect(promotedLive?.status).toBe("live");
      expect(promotedLive?.releaseId).toBe(releaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
      expect(
        harness.apps.findEnvironment(harness.app.id, "production")?.releaseId,
      ).toBe(releaseId);

      const stagingPayload = await fetchApp(stagingEnvironment.port);
      expect(stagingPayload.env).toBe("staging");
      expect(stagingPayload.releaseId).toBe(releaseId);

      const productionPayload = await fetchApp(productionEnvironment.port);
      expect(productionPayload.env).toBe("production");
      expect(productionPayload.releaseId).toBe(releaseId);
      expect(productionPayload.port).toBe(
        String(productionEnvironment.port + 20000),
      );
      const afterPromote = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      expect(afterPromote?.activeColor).toBe("green");
      expect(afterPromote?.greenReleaseId).toBe(releaseId);
      expect(afterPromote?.blueReleaseId).toBeNull();
    } finally {
      await disposeHarness(harness);
    }
  });

  test("applies env changes to a live environment without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      expect(
        await harness.pipeline.applyEnvChange(harness.app.id, "production"),
      ).toBe(false);

      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const before = await fetchApp(environment.port);
      expect(before.custom).toBeNull();

      harness.envs.replace(harness.app.id, "staging", {
        vars: [{ key: "CUSTOM_KEY", value: "from-env" }],
      });
      expect(
        await harness.pipeline.applyEnvChange(harness.app.id, "staging"),
      ).toBe(true);

      const after = await fetchApp(environment.port);
      expect(after.custom).toBe("from-env");
      expect(after.releaseId).toBe(releaseId);
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(releaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("runs staging and production with separate DATA_DIRs", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      const stagingDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const releaseId = harness.queue.getDeployment(
        stagingDeploy.id,
      )?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      await addNote(staging.port, "from staging");

      const promote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(promote.id)?.status).toBe("live");
      expect((await fetchSqlite(production.port)).notes).toEqual([]);
      await addNote(production.port, "from production");

      expect((await fetchSqlite(staging.port)).notes).toEqual(["from staging"]);
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "from production",
      ]);
      expect(
        existsSync(
          join(harness.dataDir, "apps", "hello", "data", "staging", "app.db"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            harness.dataDir,
            "apps",
            "hello",
            "data",
            "production",
            "app.db",
          ),
        ),
      ).toBe(true);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("snapshots SQLite data before switching production", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      const firstDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstLive = harness.queue.getDeployment(firstDeploy.id);
      expect(firstLive?.status).toBe("live");
      const firstReleaseId = firstLive?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");
      await addNote(staging.port, "before promote");
      const afterStagingDeploy = harness.snapshots.list(harness.app.id);
      expect(afterStagingDeploy).toHaveLength(1);
      expect(afterStagingDeploy[0]?.reason).toBe("pre-staging");
      expect(afterStagingDeploy[0]?.environment).toBe("staging");
      expect(afterStagingDeploy[0]?.files).toEqual([]);

      const firstPromote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId: firstReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstPromoted = harness.queue.getDeployment(firstPromote.id);
      expect(firstPromoted?.status).toBe("live");
      expect(firstPromoted?.releaseId).toBe(firstReleaseId);

      const afterFirstPromote = harness.snapshots.list(harness.app.id);
      expect(afterFirstPromote).toHaveLength(2);
      const firstSnapshot = afterFirstPromote.find(
        (snapshot) => snapshot.reason === "pre-production",
      );
      if (!firstSnapshot) throw new Error("Expected a pre-production snapshot");
      expect(firstSnapshot.environment).toBe("production");
      expect(firstSnapshot.releaseId).toBeNull();
      expect(firstSnapshot.files).toEqual([]);
      expect((await fetchSqlite(production.port)).notes).toEqual([]);

      await addNote(production.port, "after promote");
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "after promote",
      ]);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before promote",
      ]);

      const secondDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const secondLive = harness.queue.getDeployment(secondDeploy.id);
      expect(secondLive?.status).toBe("live");
      const secondReleaseId = secondLive?.releaseId;
      if (!secondReleaseId) throw new Error("Expected a second release");
      expect(secondReleaseId).not.toBe(firstReleaseId);
      await addNote(staging.port, "after staging deploy");

      const secondPromote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId: secondReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const secondPromoted = harness.queue.getDeployment(secondPromote.id);
      expect(secondPromoted?.status).toBe("live");
      expect(secondPromoted?.releaseId).toBe(secondReleaseId);

      const afterSecondPromote = harness.snapshots.list(harness.app.id);
      expect(afterSecondPromote).toHaveLength(4);
      const secondSnapshot = afterSecondPromote[0]!;
      expect(secondSnapshot.environment).toBe("production");
      expect(secondSnapshot.reason).toBe("pre-production");
      expect(secondSnapshot.releaseId).toBe(firstReleaseId);
      expect(secondSnapshot.files.map((file) => file.path)).toEqual(["app.db"]);
      expect(snapshotNotes(harness, secondSnapshot.id)).toEqual([
        "after promote",
      ]);
      const stagingSnapshot = afterSecondPromote[1]!;
      expect(stagingSnapshot.environment).toBe("staging");
      expect(stagingSnapshot.reason).toBe("pre-staging");
      expect(stagingSnapshot.files.map((file) => file.path)).toEqual([
        "app.db",
      ]);
      expect(snapshotNotes(harness, stagingSnapshot.id)).toEqual([
        "before promote",
      ]);
      expect(
        afterSecondPromote.some((snapshot) => snapshot.id === firstSnapshot.id),
      ).toBe(true);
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
    } finally {
      await disposeHarness(harness);
    }
  });

  test("restores only the snapshot's environment", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      const deploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deploy.id);
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      await addNote(staging.port, "staging kept");
      const snapshot = harness.snapshots.create(harness.app.id, {
        environment: "staging",
        reason: "manual",
      });

      const promote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(promote.id)?.status).toBe("live");
      await addNote(production.port, "production kept");
      await addNote(staging.port, "staging dropped");
      await addNote(production.port, "production dropped");

      const result = await harness.pipeline.restoreSnapshot(
        harness.app.id,
        snapshot.id,
      );
      expect(result.restarted).toEqual(["staging"]);
      expect(snapshotNotes(harness, result.snapshot.id)).toEqual([
        "staging kept",
      ]);
      expect((await fetchSqlite(staging.port)).notes).toEqual(["staging kept"]);
      expect((await fetchSqlite(production.port)).releaseId).toBe(releaseId);
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "production kept",
        "production dropped",
      ]);
      expect(harness.snapshots.list(harness.app.id)[0]?.environment).toBe(
        "staging",
      );
    } finally {
      await disposeHarness(harness);
    }
  });

  test("snapshots staging data before a staging deploy", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      if (!staging) throw new Error("Expected an environment");

      const first = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(first.id)?.status).toBe("live");
      await addNote(staging.port, "before redeploy");

      const second = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(second.id)?.status).toBe("live");

      const snapshots = harness.snapshots.list(harness.app.id);
      expect(snapshots).toHaveLength(2);
      const latest = snapshots[0]!;
      expect(latest.environment).toBe("staging");
      expect(latest.reason).toBe("pre-staging");
      expect(latest.releaseId).not.toBeNull();
      expect(latest.files.map((file) => file.path)).toEqual(["app.db"]);
      expect(snapshotNotes(harness, latest.id)).toEqual(["before redeploy"]);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "before redeploy",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("restores a snapshot, replacing SQLite data and restarting the app", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      if (!staging) throw new Error("Expected an environment");

      const deploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deploy.id);
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");

      await addNote(staging.port, "kept");
      const snapshot = harness.snapshots.create(harness.app.id, {
        reason: "manual",
        environment: "staging",
      });
      expect(snapshot.environment).toBe("staging");
      expect(snapshot.files.map((file) => file.path)).toEqual(["app.db"]);
      await addNote(staging.port, "dropped");
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "kept",
        "dropped",
      ]);

      const result = await harness.pipeline.restoreSnapshot(
        harness.app.id,
        snapshot.id,
      );
      expect(result.snapshot.id).toBe(snapshot.id);
      expect(result.restarted).toEqual(["staging"]);
      expect(result.preRestoreSnapshot).not.toBeNull();
      const preRestore = result.preRestoreSnapshot;
      if (!preRestore) throw new Error("Expected a pre-restore snapshot");
      expect(preRestore.reason).toBe("pre-restore");
      expect(preRestore.environment).toBe("staging");
      expect(preRestore.releaseId).toBe(releaseId);
      expect(snapshotNotes(harness, preRestore.id)).toEqual([
        "kept",
        "dropped",
      ]);

      const after = await fetchSqlite(staging.port);
      expect(after.notes).toEqual(["kept"]);
      expect(after.releaseId).toBe(releaseId);
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(releaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);

      const undo = await harness.pipeline.restoreSnapshot(
        harness.app.id,
        preRestore.id,
      );
      expect(undo.restarted).toEqual(["staging"]);
      expect((await fetchSqlite(staging.port)).notes).toEqual([
        "kept",
        "dropped",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("refuses production restores until the snapshot's release is live", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      async function deployStaging(): Promise<string> {
        const deployment = harness.queue.enqueue({
          appId: harness.app.id,
          environment: "staging",
          ref: "refs/heads/main",
          sha: SQLITE_SHA,
          trigger: "dashboard",
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live?.status).toBe("live");
        const releaseId = live?.releaseId;
        if (!releaseId) throw new Error("Expected a release");
        return releaseId;
      }

      async function promote(
        releaseId: string,
        trigger: "promote" | "rollback",
      ): Promise<void> {
        const deployment = harness.queue.enqueue({
          appId: harness.app.id,
          environment: "production",
          ref: "refs/heads/main",
          sha: SQLITE_SHA,
          trigger,
          releaseId,
        });
        expect(await harness.queue.processNext()).toBe(true);
        expect(harness.queue.getDeployment(deployment.id)?.status).toBe("live");
      }

      const first = await deployStaging();
      await promote(first, "promote");
      const second = await deployStaging();
      await promote(second, "promote");
      await addNote(production.port, "release two data");
      const releases = harness.releases
        .listByApp(harness.app.id)
        .map((release) => release.id);
      if (releases.length < 2) throw new Error("Expected two releases");
      let snapshot = null;
      for (const candidate of harness.snapshots.list(harness.app.id)) {
        if (
          candidate.reason === "pre-production" &&
          candidate.releaseId === first
        ) {
          snapshot = candidate;
          break;
        }
      }
      if (!snapshot) throw new Error("Expected a pre-production snapshot");

      await expect(
        harness.pipeline.restoreSnapshot(harness.app.id, snapshot.id),
      ).rejects.toMatchObject({
        status: 409,
        code: "RESTORE_RELEASE_MISMATCH",
      });

      await promote(first, "rollback");
      const result = await harness.pipeline.restoreSnapshot(
        harness.app.id,
        snapshot.id,
      );
      expect(result.restarted).toEqual(["production"]);
      expect(
        harness.apps.findEnvironment(harness.app.id, "production")?.releaseId,
      ).toBe(first);
      expect((await fetchSqlite(production.port)).releaseId).toBe(first);
      await addNote(production.port, "live after restore");
      expect((await fetchSqlite(production.port)).notes).toEqual([
        "live after restore",
      ]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps production live when the pre-production snapshot fails", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      const firstDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstReleaseId = harness.queue.getDeployment(
        firstDeploy.id,
      )?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");

      const firstPromote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId: firstReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(firstPromote.id)?.status).toBe("live");
      expect(
        harness.snapshots
          .list(harness.app.id)
          .filter((snapshot) => snapshot.reason === "pre-production"),
      ).toHaveLength(1);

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

      const secondDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const secondReleaseId = harness.queue.getDeployment(
        secondDeploy.id,
      )?.releaseId;
      if (!secondReleaseId) throw new Error("Expected a second release");

      const secondPromote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: SQLITE_SHA,
        trigger: "promote",
        releaseId: secondReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(secondPromote.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("broken.db");
      expect(failed?.releaseId).toBe(secondReleaseId);

      expect(
        harness.apps.findEnvironment(harness.app.id, "production")?.releaseId,
      ).toBe(firstReleaseId);
      const payload = await fetchSqlite(production.port);
      expect(payload.releaseId).toBe(firstReleaseId);
      expect(
        harness.snapshots
          .list(harness.app.id)
          .filter((snapshot) => snapshot.reason === "pre-production"),
      ).toHaveLength(1);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("flips production between blue and green, rolls back and restores the front door", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!staging || !production) throw new Error("Expected environments");

      async function deployStaging(sha: string): Promise<string> {
        const deployment = harness.queue.enqueue({
          appId: harness.app.id,
          environment: "staging",
          ref: "refs/heads/main",
          sha,
          trigger: "dashboard",
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live?.status).toBe("live");
        const releaseId = live?.releaseId;
        if (!releaseId) throw new Error("Expected a release");
        return releaseId;
      }

      async function promote(
        releaseId: string,
        trigger: "promote" | "rollback",
      ): Promise<string> {
        const deployment = harness.queue.enqueue({
          appId: harness.app.id,
          environment: "production",
          ref: "refs/heads/main",
          sha: VALID_SHA,
          trigger,
          releaseId,
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live?.status).toBe("live");
        return releaseId;
      }

      const first = await deployStaging(VALID_SHA);
      await promote(first, "promote");
      expect((await fetchApp(production.port)).releaseId).toBe(first);
      expect((await fetchApp(production.port)).port).toBe(
        String(production.port + 20000),
      );
      let row = harness.apps.findEnvironment(harness.app.id, "production");
      expect(row?.activeColor).toBe("green");
      expect(row?.releaseId).toBe(first);
      expect(row?.greenReleaseId).toBe(first);
      expect(row?.blueReleaseId).toBeNull();

      const second = await deployStaging(VALID_SHA);
      await promote(second, "promote");
      const secondPayload = await fetchApp(production.port);
      expect(secondPayload.releaseId).toBe(second);
      expect(secondPayload.port).toBe(String(production.port + 10000));
      row = harness.apps.findEnvironment(harness.app.id, "production");
      expect(row?.activeColor).toBe("blue");
      expect(row?.releaseId).toBe(second);
      expect(row?.blueReleaseId).toBe(second);
      expect(row?.greenReleaseId).toBeNull();

      await promote(first, "rollback");
      const rollbackPayload = await fetchApp(production.port);
      expect(rollbackPayload.releaseId).toBe(first);
      expect(rollbackPayload.port).toBe(String(production.port + 20000));
      row = harness.apps.findEnvironment(harness.app.id, "production");
      expect(row?.activeColor).toBe("green");

      await harness.pipeline.shutdown();
      await expect(fetchApp(production.port)).rejects.toThrow();
      harness.pipeline.restoreFrontDoors();
      const restored = await fetchApp(production.port);
      expect(restored.releaseId).toBe(first);
      expect(restored.env).toBe("production");
    } finally {
      await disposeHarness(harness);
    }
  });

  test("restarts production with updated env on the idle colour and swaps over", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!production) throw new Error("Expected an environment");

      const staging = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const releaseId = harness.queue.getDeployment(staging.id)?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "promote",
        releaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect((await fetchApp(production.port)).custom).toBeNull();

      harness.envs.replace(harness.app.id, "production", {
        vars: [{ key: "CUSTOM_KEY", value: "prod-env" }],
      });
      expect(
        await harness.pipeline.applyEnvChange(harness.app.id, "production"),
      ).toBe(true);

      const payload = await fetchApp(production.port);
      expect(payload.custom).toBe("prod-env");
      expect(payload.releaseId).toBe(releaseId);
      expect(payload.port).toBe(String(production.port + 10000));
      const row = harness.apps.findEnvironment(harness.app.id, "production");
      expect(row?.activeColor).toBe("blue");
      expect(row?.blueReleaseId).toBe(releaseId);
      expect(row?.greenReleaseId).toBeNull();
      expect(
        harness.snapshots.list(harness.app.id).map((item) => item.reason),
      ).toEqual(["pre-production", "pre-production", "pre-staging"]);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps the old colour serving when the new production colour fails health", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const production = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!production) throw new Error("Expected an environment");

      const firstStaging = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstReleaseId = harness.queue.getDeployment(
        firstStaging.id,
      )?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a release");
      harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "promote",
        releaseId: firstReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);

      const secondStaging = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: PROD_BROKEN_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failedReleaseId = harness.queue.getDeployment(
        secondStaging.id,
      )?.releaseId;
      if (!failedReleaseId) throw new Error("Expected a release");

      const secondPromote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: PROD_BROKEN_SHA,
        trigger: "promote",
        releaseId: failedReleaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);
      const failed = harness.queue.getDeployment(secondPromote.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");

      const row = harness.apps.findEnvironment(harness.app.id, "production");
      expect(row?.activeColor).toBe("green");
      expect(row?.releaseId).toBe(firstReleaseId);
      expect(row?.blueReleaseId).toBeNull();
      const payload = await fetchApp(production.port);
      expect(payload.releaseId).toBe(firstReleaseId);
      expect(payload.gitSha).toBe(VALID_SHA);
      await expect(fetchApp(production.port + 10000)).rejects.toThrow();
    } finally {
      await disposeHarness(harness);
    }
  });

  test("prunes old releases after a deploy and keeps live environments' releases", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      releaseRetention: 2,
    });
    try {
      const staging = harness.apps.findEnvironment(harness.app.id, "staging");
      if (!staging) throw new Error("Expected an environment");
      const releaseDir = (releaseId: string): string =>
        join(harness.dataDir, "apps", "hello", "releases", releaseId);

      async function deployStaging(): Promise<string> {
        const deployment = harness.queue.enqueue({
          appId: harness.app.id,
          environment: "staging",
          ref: "refs/heads/main",
          sha: VALID_SHA,
          trigger: "dashboard",
        });
        expect(await harness.queue.processNext()).toBe(true);
        const live = harness.queue.getDeployment(deployment.id);
        expect(live?.status).toBe("live");
        const releaseId = live?.releaseId;
        if (!releaseId) throw new Error("Expected a release");
        return releaseId;
      }

      const first = await deployStaging();
      const promote = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "promote",
        releaseId: first,
      });
      expect(await harness.queue.processNext()).toBe(true);
      expect(harness.queue.getDeployment(promote.id)?.status).toBe("live");
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);

      const second = await deployStaging();
      const third = await deployStaging();
      expect(
        harness.releases.listByApp(harness.app.id).map((r) => r.id),
      ).toEqual([third, second, first]);
      expect(existsSync(releaseDir(first))).toBe(true);

      const fourth = await deployStaging();
      expect(
        harness.releases.listByApp(harness.app.id).map((r) => r.id),
      ).toEqual([fourth, third, first]);
      expect(existsSync(releaseDir(fourth))).toBe(true);
      expect(existsSync(releaseDir(third))).toBe(true);
      expect(existsSync(releaseDir(second))).toBe(false);
      expect(existsSync(releaseDir(first))).toBe(true);

      const payload = await fetchApp(staging.port);
      expect(payload.releaseId).toBe(fourth);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("builds a package build script and serves the output directory as a static site", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      outputDirectory: "dist",
    });
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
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
      expect(existsSync(join(releaseDir, "public", "index.html"))).toBe(true);
      expect(existsSync(join(releaseDir, "public", "assets", "app.js"))).toBe(
        true,
      );
      const manifest = JSON.parse(
        readFileSync(join(releaseDir, "manifest.json"), "utf8"),
      ) as { entry: string | null; outputDirectory: string | null };
      expect(manifest.entry).toBeNull();
      expect(manifest.outputDirectory).toBe("dist");

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");
      const base = `http://127.0.0.1:${environment.port}`;
      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await index.text()).toContain("static site fixture");

      const spa = await fetch(`${base}/tryout/hasil/1`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("static site fixture");

      const asset = await fetch(`${base}/assets/app.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("javascript");
      expect(await asset.text()).toContain("bunstation static fixture");

      const missing = await fetch(`${base}/assets/missing.js`);
      expect(missing.status).toBe(404);
      await missing.body?.cancel();

      const post = await fetch(`${base}/`, { method: "POST" });
      expect(post.status).toBe(405);
      await post.body?.cancel();

      const logs = harness.logs.list(deployment.id).join("\n");
      expect(logs).toContain("running bun run build");
      expect(logs).toContain("copied build output dist to public/");
      expect(logs).toContain("entry: built-in static server");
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
        appId: harness.app.id,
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
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(0);
    } finally {
      await disposeHarness(harness);
    }
  });
});
