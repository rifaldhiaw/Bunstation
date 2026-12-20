import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/lib/db.ts";
import { AppService } from "../src/services/apps.ts";
import {
  SystemHealthService,
  type HostMetrics,
} from "../src/services/system-health.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-health-"));
  dirs.push(dir);
  return dir;
}

function metrics(overrides: Partial<HostMetrics> = {}): HostMetrics {
  return {
    uptimeSeconds: 3600,
    cpu: { cores: 4, total: 1000, idle: 800 },
    load: [0.5, 0.25, 0.1],
    memory: { totalBytes: 8_000, availableBytes: 2_000 },
    disk: { totalBytes: 10_000, usedBytes: 6_000, availableBytes: 3_000 },
    ...overrides,
  };
}

describe("SystemHealthService", () => {
  test("samples CPU, memory, disk and per-app storage and bounds history", () => {
    const dir = makeDir();
    const db = openDatabase(":memory:");
    const apps = new AppService(db, { portStart: 23500, portEnd: 23599 });
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    const apiDir = join(dir, "apps", "api");
    mkdirSync(join(apiDir, "releases", "r1"), { recursive: true });
    mkdirSync(join(apiDir, "env"), { recursive: true });
    writeFileSync(join(apiDir, "releases", "r1", "app.aot"), "a".repeat(100));
    writeFileSync(join(apiDir, "env", "staging.env"), "12345");
    const webDir = join(dir, "apps", "web");
    mkdirSync(join(webDir, "builds", "w1"), { recursive: true });
    writeFileSync(join(webDir, "builds", "w1", "out"), "b".repeat(500));

    let current = metrics();
    let clock = new Date("2026-03-01T10:00:00.000Z");
    const health = new SystemHealthService(apps, dir, {
      collect: () => current,
      measureMemory: (app) => (app.name === "api" ? 12_000 : 4_000),
      now: () => clock,
      historyLimit: 2,
    });

    current = metrics({
      uptimeSeconds: 7200,
      cpu: { cores: 4, total: 2000, idle: 1300 },
      load: [1.234, 0.5, 0.125],
    });
    clock = new Date("2026-03-01T10:00:03.000Z");
    const first = health.sample();
    expect(first.sample).toMatchObject({
      at: "2026-03-01T10:00:03.000Z",
      uptimeSeconds: 7200,
      cpu: { cores: 4, usagePercent: 50, load1: 1.23 },
      memory: { totalBytes: 8_000, usedBytes: 6_000, percent: 75 },
      disk: { path: dir, usedBytes: 6_000, percent: 66.7 },
    });
    expect(first.sample.apps).toEqual([
      { appId: web.id, appName: "web", bytes: 500, memoryBytes: 4_000 },
      { appId: api.id, appName: "api", bytes: 105, memoryBytes: 12_000 },
    ]);
    expect(first.history).toHaveLength(1);

    current = metrics({
      uptimeSeconds: 7210,
      cpu: { cores: 4, total: 3000, idle: 1400 },
      load: [1, 0.75, 0.5],
      memory: { totalBytes: 8_000, availableBytes: 6_000 },
      disk: { totalBytes: 10_000, usedBytes: 1_000, availableBytes: 4_000 },
    });
    clock = new Date("2026-03-01T10:00:06.000Z");
    const second = health.sample();
    expect(second.sample).toMatchObject({
      cpu: { usagePercent: 90 },
      memory: { usedBytes: 2_000, percent: 25 },
      disk: { percent: 20 },
    });
    expect(second.history).toHaveLength(2);

    clock = new Date("2026-03-01T10:00:09.000Z");
    const third = health.sample();
    expect(third.sample.cpu.usagePercent).toBe(0);
    expect(third.history.map((point) => point.at)).toEqual([
      "2026-03-01T10:00:06.000Z",
      "2026-03-01T10:00:09.000Z",
    ]);
  });

  test("reads live host metrics with the default collector", () => {
    const dir = makeDir();
    const db = openDatabase(":memory:");
    const apps = new AppService(db, { portStart: 23500, portEnd: 23599 });
    const dataDir = join(dir, "not-created-yet");
    const status = new SystemHealthService(apps, dataDir).sample();
    expect(status.sample.disk.path).toBe(dataDir);
    expect(status.sample.cpu.cores).toBeGreaterThan(0);
    expect(status.sample.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(status.sample.memory.totalBytes).toBeGreaterThan(0);
    expect(status.sample.disk.totalBytes).toBeGreaterThan(0);
    expect(status.sample.uptimeSeconds).toBeGreaterThan(0);
    expect(status.sample.apps).toEqual([]);
    expect(status.history).toHaveLength(1);
  });
});
