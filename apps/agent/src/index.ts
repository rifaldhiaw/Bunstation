import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  builderHomeDefault,
  LocalBuilder,
  SystemdBuilder,
} from "./deploy/builder.ts";
import type { CloudflareServiceOptions } from "./integrations/cloudflare.ts";
import { loadConfig } from "./lib/config.ts";
import { openDatabase } from "./lib/db.ts";
import { DeployPipeline } from "./deploy/pipeline.ts";
import {
  DEFAULT_AGENT_BACKUP_CRON,
  DEFAULT_CLEANUP_CRON,
  DEFAULT_SNAPSHOT_CRON,
  parseCronSetting,
  Schedules,
} from "./services/schedules.ts";
import { SecretBox } from "./lib/secrets.ts";
import { createCore, createServers, type AgentServers } from "./server.ts";
import {
  DirectorySourceFetcher,
  GitHubSourceFetcher,
} from "./deploy/source.ts";
import { LocalSupervisor, type Supervisor } from "./deploy/supervisor.ts";
import { SystemdCloudflared, SystemdSupervisor } from "./deploy/systemd.ts";

const config = loadConfig();
const db = openDatabase(config.dbPath);

const systemdEnabled = shouldUseSystemd();
const bunPath = resolveExecutable(
  process.env.BUNSTATION_BUN ?? process.execPath,
);
const cloudflaredPath = resolveExecutable(
  process.env.BUNSTATION_CLOUDFLARED ??
    (systemdEnabled ? "/usr/local/bin/cloudflared" : "cloudflared"),
);
const localSourceDir =
  process.env.BUNSTATION_SOURCE_DIR !== undefined &&
  process.env.BUNSTATION_SOURCE_DIR.trim() !== ""
    ? resolve(process.env.BUNSTATION_SOURCE_DIR)
    : null;
const githubToken = process.env.BUNSTATION_GITHUB_TOKEN ?? null;
const healthTimeoutMs = readPositiveNumber(
  "BUNSTATION_HEALTH_TIMEOUT_MS",
  15000,
);
const commandTimeoutMs = readPositiveNumber(
  "BUNSTATION_COMMAND_TIMEOUT_MS",
  300000,
);
const snapshotRetention = readPositiveNumber(
  "BUNSTATION_SNAPSHOT_RETENTION",
  5,
);
const releaseRetention = readPositiveNumber("BUNSTATION_RELEASE_RETENTION", 5);
const snapshotCron = parseCronSetting(
  process.env.BUNSTATION_SNAPSHOT_CRON,
  DEFAULT_SNAPSHOT_CRON,
);
const cleanupCron = parseCronSetting(
  process.env.BUNSTATION_CLEANUP_CRON,
  DEFAULT_CLEANUP_CRON,
);
const agentBackupCron = parseCronSetting(
  process.env.BUNSTATION_AGENT_BACKUP_CRON,
  DEFAULT_AGENT_BACKUP_CRON,
);
const agentBackupRetention = readPositiveNumber(
  "BUNSTATION_AGENT_BACKUP_RETENTION",
  5,
);
const uiDev = config.uiDev === true && !isAotProgram();
const builderUserSetting = process.env.BUNSTATION_BUILDER_USER?.trim();
const builder =
  systemdEnabled && builderUserSetting !== "off" && builderUserSetting !== ""
    ? new SystemdBuilder({
        user: builderUserSetting ?? "builder",
        homeDir:
          process.env.BUNSTATION_BUILDER_HOME?.trim() ||
          builderHomeDefault(config.dataDir),
        log: (line) => console.log(line),
      })
    : new LocalBuilder();

const supervisor: Supervisor = systemdEnabled
  ? new SystemdSupervisor({ dataDir: config.dataDir })
  : new LocalSupervisor();
const followLogs = supervisor.followLogs?.bind(supervisor);
const secrets = SecretBox.fromFile(join(config.dataDir, "secrets.key"));
const cloudflareLog = (line: string): void => console.log(line);
const cloudflareOptions: CloudflareServiceOptions = systemdEnabled
  ? {
      cloudflared: new SystemdCloudflared({
        path: cloudflaredPath,
        log: cloudflareLog,
      }),
      deployPort: config.publicPort,
      managementPort: config.managementPort,
      log: cloudflareLog,
    }
  : {
      cloudflaredPath,
      deployPort: config.publicPort,
      managementPort: config.managementPort,
      log: cloudflareLog,
    };

const core = createCore(
  db,
  ({
    apps,
    releases,
    envs,
    envTemplates,
    snapshots,
    runtimes,
    github,
    runtimeLogs,
  }) =>
    new DeployPipeline(
      { db, apps, releases, envs, envTemplates, snapshots, runtimeLogs },
      {
        dataDir: config.dataDir,
        bunPath,
        sourceFetcher:
          localSourceDir !== null
            ? new DirectorySourceFetcher(localSourceDir)
            : new GitHubSourceFetcher({
                // Private repos use BUNSTATION_GITHUB_TOKEN or the token
                // stored by the dashboard GitHub connection.
                token: () => githubToken ?? github.accessToken(),
              }),
        supervisor,
        healthTimeoutMs,
        healthPollMs: 200,
        commandTimeoutMs,
        releaseRetention,
        runtimes,
        builder,
      },
    ),
  {
    secrets,
    cloudflare: cloudflareOptions,
    cleanupApp: (app) => supervisor.cleanupApp(app),
    dataDir: config.dataDir,
    snapshotRetention,
    backupRetention: agentBackupRetention,
    storage: {},
    runtimeLogs:
      followLogs === undefined
        ? {}
        : {
            follow: (target, onLine) => followLogs(target, onLine),
          },
    systemHealth: {
      measureMemory: (app) => supervisor.measureMemory?.(app) ?? 0,
    },
    updates: {
      supported:
        systemdEnabled &&
        process.getuid?.() === 0 &&
        (process.env.INVOCATION_ID ?? "") !== "" &&
        existsSync("/opt/bunstation/bunstation.aot"),
      repo: process.env.BUNSTATION_REPO?.trim() || undefined,
    },
    onLog: (deploymentId, line) => {
      console.log(`[deploy ${deploymentId}] ${line}`);
    },
    runtimes: {
      versionsDir:
        process.env.BUNSTATION_BUN_VERSIONS_DIR ??
        (systemdEnabled
          ? "/opt/bun/versions"
          : join(config.dataDir, "bun", "versions")),
      baseBunPath: bunPath,
      baseBunVersion: process.versions.bun,
      unitDir: "/etc/systemd/system",
      log: (line) => console.log(line),
    },
  },
);

core.queue.recoverInterrupted();
core.cloudflare.resume();
// Reconcile tunnel, DNS and the dashboard Access app on start, so an upgrade
// or a manual change in Cloudflare repairs itself without a dashboard visit.
void core.cloudflare.trySync();
const schedules = new Schedules(
  { apps: core.apps, snapshots: core.snapshots, backups: core.backups },
  {
    snapshotCron,
    cleanupCron,
    agentBackupCron,
    log: (line) => console.log(line),
  },
);
schedules.start();
const cloudflare = core.cloudflare.status();

let servers: AgentServers;
try {
  servers = createServers({ ...config, uiDev }, core);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[agent] failed to start: ${message}`);
  db.close();
  process.exit(1);
}

core.queue.start();

console.log(
  `[agent] ${config.dbPath} — management http://${config.hostname}:${servers.management.port}, deploy API http://${config.hostname}:${servers.deploy.port}`,
);
console.log(
  `[agent] bun ${process.versions.bun} (${bunPath}); builds: as ${builder.describe()}; supervisor: ${
    systemdEnabled ? "systemd" : "local child processes"
  }; source: ${
    localSourceDir !== null
      ? `LOCAL DIRECTORY ${localSourceDir} (development override)`
      : `GitHub codeload${
          githubToken !== null || core.github.accessToken() !== null
            ? " with token"
            : " (public repos only)"
        }`
  }`,
);
console.log(
  config.webhookSecret !== undefined && config.webhookSecret !== null
    ? `[agent] GitHub push webhook: POST /github on the deploy API port (main -> staging; promote prod in the dashboard)`
    : "[agent] GitHub push webhook disabled; set BUNSTATION_WEBHOOK_SECRET to enable main -> staging pushes",
);
console.log(
  cloudflare.connected
    ? `[agent] Cloudflare: ${cloudflare.zoneName} (${cloudflare.tunnelName}); cloudflared ${cloudflare.cloudflaredRunning ? "running" : "not running"}`
    : "[agent] Cloudflare not connected (connect in the dashboard)",
);
const github = core.github.status();
console.log(
  github.connected
    ? `[agent] GitHub: ${github.login} (${github.webhookUrl ?? "connect Cloudflare for webhook delivery"})`
    : "[agent] GitHub not connected (connect in the dashboard to set up webhooks automatically)",
);
console.log(
  `[agent] dashboard http://${config.hostname}:${servers.management.port}/ ${
    uiDev ? "(dev UI: HMR and per-request bundling)" : "(embedded in the agent)"
  } (open it through the SSH tunnel)`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agent] ${signal} received, shutting down`);
  schedules.stop();
  core.runtimeLogs.shutdown();
  await core.queue.stop();
  await supervisor.stopAll();
  await core.cloudflare.shutdown();
  await servers.stop();
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

function shouldUseSystemd(): boolean {
  const mode = process.env.BUNSTATION_SUPERVISOR ?? "auto";
  if (mode === "local") return false;
  if (mode === "systemd") return true;
  return process.platform === "linux" && existsSync("/run/systemd/system");
}

function isAotProgram(): boolean {
  // Compiled binaries and AOT program files run from Bun's virtual root;
  // their dashboard manifest is prebuilt, so the dev server only applies
  // when running from source.
  return Bun.main.startsWith("/$bunfs/");
}

function resolveExecutable(value: string): string {
  if (value.includes("/")) return resolve(value);
  return Bun.which(value) ?? value;
}

function readPositiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
