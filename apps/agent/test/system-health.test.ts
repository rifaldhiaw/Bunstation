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
    const empty = apps.create({
      name: "empty",
      repoUrl: "https://github.com/acme/empty",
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
    expect(first.sample.at).toBe("2026-03-01T10:00:03.000Z");
    expect(first.sample.uptimeSeconds).toBe(7200);
    expect(first.sample.cpu).toEqual({
      cores: 4,
      usagePercent: 50,
      load1: 1.23,
      load5: 0.5,
      load15: 0.13,
    });
    expect(first.sample.memory).toEqual({
      totalBytes: 8_000,
      usedBytes: 6_000,
      availableBytes: 2_000,
      percent: 75,
    });
    expect(first.sample.disk).toEqual({
      path: dir,
      totalBytes: 10_000,
      usedBytes: 6_000,
      availableBytes: 3_000,
      percent: 66.7,
    });
    expect(first.sample.apps).toEqual([
      { appId: web.id, appName: "web", bytes: 500 },
      { appId: api.id, appName: "api", bytes: 105 },
      { appId: empty.id, appName: "empty", bytes: 0 },
    ]);
    expect(first.history).toEqual([
      {
        at: "2026-03-01T10:00:03.000Z",
        cpuPercent: 50,
        memoryPercent: 75,
        diskPercent: 66.7,
      },
    ]);

    current = metrics({
      uptimeSeconds: 7210,
      cpu: { cores: 4, total: 3000, idle: 1400 },
      load: [1, 0.75, 0.5],
      memory: { totalBytes: 8_000, availableBytes: 6_000 },
      disk: { totalBytes: 10_000, usedBytes: 1_000, availableBytes: 4_000 },
    });
    clock = new Date("2026-03-01T10:00:06.000Z");
    const second = health.sample();
    expect(second.sample.cpu.usagePercent).toBe(90);
    expect(second.sample.memory.usedBytes).toBe(2_000);
    expect(second.sample.memory.percent).toBe(25);
    expect(second.sample.disk.percent).toBe(20);
    expect(second.history).toHaveLength(2);
    expect(second.history.map((point) => point.at)).toEqual([
      "2026-03-01T10:00:03.000Z",
      "2026-03-01T10:00:06.000Z",
    ]);

    clock = new Date("2026-03-01T10:00:09.000Z");
    const third = health.sample();
    expect(third.sample.cpu.usagePercent).toBe(0);
    expect(third.history.map((point) => point.at)).toEqual([
      "2026-03-01T10:00:06.000Z",
      "2026-03-01T10:00:09.000Z",
    ]);
    expect(third.history[1]).toEqual({
      at: "2026-03-01T10:00:09.000Z",
      cpuPercent: 0,
      memoryPercent: 25,
      diskPercent: 20,
    });
  });

  test("reads live host metrics with the default collector", () => {
    const dir = makeDir();
    const db = openDatabase(":memory:");
    const apps = new AppService(db, { portStart: 23500, portEnd: 23599 });
    const dataDir = join(dir, "not-created-yet");
    const health = new SystemHealthService(apps, dataDir);
    const status = health.sample();

    expect(status.sample.disk.path).toBe(dataDir);
    expect(status.sample.cpu.cores).toBeGreaterThan(0);
    expect(status.sample.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(status.sample.cpu.usagePercent).toBeLessThanOrEqual(100);
    expect(status.sample.memory.totalBytes).toBeGreaterThan(0);
    expect(status.sample.memory.usedBytes).toBeGreaterThanOrEqual(0);
    expect(status.sample.memory.availableBytes).toBeGreaterThanOrEqual(0);
    expect(
      status.sample.memory.usedBytes + status.sample.memory.availableBytes,
    ).toBe(status.sample.memory.totalBytes);
    expect(status.sample.disk.totalBytes).toBeGreaterThan(0);
    expect(status.sample.disk.usedBytes).toBeGreaterThanOrEqual(0);
    expect(status.sample.disk.percent).toBeGreaterThanOrEqual(0);
    expect(status.sample.disk.percent).toBeLessThanOrEqual(100);
    expect(status.sample.uptimeSeconds).toBeGreaterThan(0);
    expect(status.sample.apps).toEqual([]);
    expect(status.history).toHaveLength(1);
  });
});
