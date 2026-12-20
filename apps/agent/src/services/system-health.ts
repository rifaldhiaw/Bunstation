import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statfsSync,
} from "node:fs";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  App,
  AppUsageInfo,
  SystemHealthPoint,
  SystemHealthSample,
  SystemHealthStatus,
} from "@bunstation/shared";
import { cgroupAppMemory, DEFAULT_CGROUP_ROOT } from "../deploy/systemd.ts";
import type { AppService } from "./apps.ts";

export interface CpuCounters {
  cores: number;
  total: number;
  idle: number;
}

export interface HostMetrics {
  uptimeSeconds: number;
  cpu: CpuCounters;
  load: readonly [number, number, number];
  memory: { totalBytes: number; availableBytes: number };
  disk: { totalBytes: number; usedBytes: number; availableBytes: number };
}

export interface SystemHealthServiceOptions {
  collect?: () => HostMetrics;
  measureApp?: (appDir: string) => number;
  measureMemory?: (app: Pick<App, "id" | "name">) => number;
  now?: () => Date;
  historyLimit?: number;
}

const DEFAULT_HISTORY_LIMIT = 100;

export class SystemHealthService {
  private readonly dataDir: string;
  private readonly collect: () => HostMetrics;
  private readonly measureApp: (appDir: string) => number;
  private readonly measureMemory: (app: Pick<App, "id" | "name">) => number;
  private readonly now: () => Date;
  private readonly historyLimit: number;
  private previousCpu: CpuCounters;
  private readonly history: SystemHealthPoint[] = [];

  constructor(
    private readonly apps: AppService,
    dataDir: string,
    options: SystemHealthServiceOptions = {},
  ) {
    this.dataDir = resolve(dataDir);
    this.collect = options.collect ?? (() => readHostMetrics(this.dataDir));
    this.measureApp = options.measureApp ?? directoryBytes;
    this.measureMemory =
      options.measureMemory ??
      ((app) => cgroupAppMemory(DEFAULT_CGROUP_ROOT, app.name));
    this.now = options.now ?? (() => new Date());
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(this.historyLimit) || this.historyLimit < 1) {
      throw new Error(
        `Health history limit must be a positive integer: ${this.historyLimit}`,
      );
    }
    // Capture a CPU baseline so the first sample reports usage since startup.
    this.previousCpu = this.collect().cpu;
  }

  sample(): SystemHealthStatus {
    const raw = this.collect();
    const at = this.now().toISOString();

    const cpuPercent = cpuUsagePercent(this.previousCpu, raw.cpu);
    this.previousCpu = raw.cpu;

    const availableBytes = clamp(
      raw.memory.availableBytes,
      0,
      raw.memory.totalBytes,
    );
    const usedBytes = raw.memory.totalBytes - availableBytes;
    const memoryPercent = percentOf(usedBytes, raw.memory.totalBytes);
    const diskPercent = percentOf(
      raw.disk.usedBytes,
      raw.disk.usedBytes + raw.disk.availableBytes,
    );

    const apps: AppUsageInfo[] = this.apps
      .list()
      .map((app) => ({
        appId: app.id,
        appName: app.name,
        bytes: this.measureApp(join(this.dataDir, "apps", app.name)),
        memoryBytes: Math.max(0, this.measureMemory(app)),
      }))
      .sort(
        (left, right) =>
          right.bytes - left.bytes || left.appName.localeCompare(right.appName),
      );

    const sample: SystemHealthSample = {
      at,
      uptimeSeconds: Math.max(0, raw.uptimeSeconds),
      cpu: {
        cores: raw.cpu.cores,
        usagePercent: cpuPercent,
        load1: round(raw.load[0], 2),
        load5: round(raw.load[1], 2),
        load15: round(raw.load[2], 2),
      },
      memory: {
        totalBytes: raw.memory.totalBytes,
        usedBytes,
        availableBytes,
        percent: memoryPercent,
      },
      disk: {
        path: this.dataDir,
        totalBytes: raw.disk.totalBytes,
        usedBytes: raw.disk.usedBytes,
        availableBytes: raw.disk.availableBytes,
        percent: diskPercent,
      },
      apps,
    };

    this.history.push({ at, cpuPercent, memoryPercent, diskPercent });
    if (this.history.length > this.historyLimit) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }

    return {
      sample,
      history: this.history.map((point) => ({ ...point })),
    };
  }
}

export function readHostMetrics(dataDir: string): HostMetrics {
  const load = loadavg();
  return {
    uptimeSeconds: uptime(),
    cpu: readCpuCounters(),
    load: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    memory: readMemory(),
    disk: readDiskSpace(dataDir),
  };
}

export function directoryBytes(path: string): number {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return 0;
  }
  if (stats.isFile()) return stats.size;
  if (!stats.isDirectory()) return 0;

  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      total += directoryBytes(child);
    } else if (entry.isFile()) {
      try {
        total += lstatSync(child).size;
      } catch {
        // file vanished while scanning
      }
    }
  }
  return total;
}

function readCpuCounters(): CpuCounters {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync("/proc/stat", "utf8");
      const line = stat.split("\n", 1)[0] ?? "";
      const fields = line.trim().split(/\s+/);
      if (fields[0] === "cpu") {
        const values = fields
          .slice(1, 9)
          .filter((value) => value !== "")
          .map((value) => Number(value));
        if (
          values.length >= 4 &&
          values.every((value) => Number.isFinite(value))
        ) {
          const idle = (values[3] ?? 0) + (values[4] ?? 0);
          const total = values.reduce((sum, value) => sum + value, 0);
          return { cores: cpus().length || 1, total, idle };
        }
      }
    } catch {
      // fall through to os.cpus()
    }
  }

  let total = 0;
  let idle = 0;
  const list = cpus();
  for (const cpu of list) {
    const times = cpu.times;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { cores: list.length || 1, total, idle };
}

function readMemory(): { totalBytes: number; availableBytes: number } {
  if (process.platform === "linux") {
    try {
      const info = readFileSync("/proc/meminfo", "utf8");
      const totalKb = meminfoKb(info, "MemTotal");
      const availableKb =
        meminfoKb(info, "MemAvailable") ??
        sumMeminfo(info, "MemFree", "Buffers", "Cached");
      if (totalKb !== null && availableKb !== null) {
        const totalBytes = totalKb * 1024;
        return {
          totalBytes,
          availableBytes: Math.min(availableKb * 1024, totalBytes),
        };
      }
    } catch {
      // fall through to os totals
    }
  }

  const totalBytes = totalmem();
  return {
    totalBytes,
    availableBytes: Math.min(freemem(), totalBytes),
  };
}

function readDiskSpace(path: string): HostMetrics["disk"] {
  try {
    const stats = statfsSync(nearestExisting(path));
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bfree * stats.bsize;
    const availableBytes = (stats.bavail ?? stats.bfree) * stats.bsize;
    return {
      totalBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      availableBytes: Math.max(0, availableBytes),
    };
  } catch {
    return { totalBytes: 0, usedBytes: 0, availableBytes: 0 };
  }
}

function nearestExisting(path: string): string {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function meminfoKb(info: string, key: string): number | null {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(info);
  return match ? Number(match[1]) : null;
}

function sumMeminfo(info: string, ...keys: string[]): number | null {
  let total = 0;
  for (const key of keys) {
    const value = meminfoKb(info, key);
    if (value === null) return null;
    total += value;
  }
  return total;
}

function cpuUsagePercent(previous: CpuCounters, current: CpuCounters): number {
  const totalDelta = current.total - previous.total;
  const idleDelta = current.idle - previous.idle;
  if (totalDelta <= 0) return 0;
  const busyDelta = Math.min(Math.max(totalDelta - idleDelta, 0), totalDelta);
  return round((busyDelta / totalDelta) * 100, 1);
}

function percentOf(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return round(clamp(part / whole, 0, 1) * 100, 1);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
