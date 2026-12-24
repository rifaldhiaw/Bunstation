import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App, Environment, Release } from "@bunstation/shared";
import { LocalSupervisor } from "../src/deploy/supervisor.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalSupervisor", () => {
  test("measures the memory of an app's child processes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-supervisor-"));
    dirs.push(dir);
    const script = join(dir, "idle.ts");
    writeFileSync(script, "setInterval(() => {}, 1000);\n");
    const seen: number[][] = [];
    const supervisor = new LocalSupervisor({
      processMemory: (pids) => {
        seen.push(pids);
        return pids.length * 2048;
      },
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const app: App = {
      id: "app-1",
      name: "api",
      repoUrl: "https://github.com/acme/api",
      rootDirectory: null,
      entry: null,
      outputDirectory: null,
      healthPath: "/",
      stagingBranch: "main",
      artifactMode: "source",
      deployMode: "push",
      startScript: false,
      createdAt,
    };
    const environment: Environment = {
      id: "env-1",
      appId: app.id,
      name: "staging",
      port: 24000,
      subdomain: null,
      releaseId: null,
      activeColor: "blue",
      blueReleaseId: null,
      greenReleaseId: null,
      createdAt,
      updatedAt: createdAt,
    };
    const release: Release = {
      id: "release-1",
      appId: app.id,
      gitSha: "a".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: "1.5.0",
      artifactPath: script,
      artifactKind: "source",
      startScript: false,
      artifactBytes: 1,
      createdAt,
    };
    try {
      await supervisor.start(
        {
          app,
          environment,
          release,
          port: environment.port,
          dataDir: join(dir, "data"),
          envDir: join(dir, "env"),
          bunPath: process.execPath,
          bunfigPath: null,
          publicDir: null,
          workingDir: join(dir, "data"),
          appRoot: join(dir, "releases", "release-1", "app"),
        },
        { log: () => {}, signal: new AbortController().signal },
      );
      expect(supervisor.measureMemory(app)).toBe(2048);
      expect(seen[0]).toHaveLength(1);
      expect(supervisor.measureMemory({ id: "other", name: "web" })).toBe(0);
    } finally {
      await supervisor.stopAll();
    }
  });
});
