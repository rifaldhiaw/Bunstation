import { ENVIRONMENT_NAMES } from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import type { BackupsService } from "./backups.ts";
import { errorMessage } from "../lib/errors.ts";
import type { SnapshotsService } from "./snapshots.ts";

export interface CronJob {
  stop(): void;
}

export type CronScheduler = (
  expression: string,
  handler: () => void,
) => CronJob;

export interface SchedulesOptions {
  snapshotCron?: string | null;
  cleanupCron?: string | null;
  agentBackupCron?: string | null;
  schedule?: CronScheduler;
  log?: (line: string) => void;
}

export const DEFAULT_SNAPSHOT_CRON = "0 3 * * *";
export const DEFAULT_CLEANUP_CRON = "30 3 * * *";
export const DEFAULT_AGENT_BACKUP_CRON = "0 4 * * *";

export function parseCronSetting(
  raw: string | undefined,
  fallback: string,
): string | null {
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "" || value === "off") return null;
  return value;
}

export class Schedules {
  private readonly jobs: CronJob[] = [];
  private readonly snapshotCron: string | null;
  private readonly cleanupCron: string | null;
  private readonly agentBackupCron: string | null;
  private readonly schedule: CronScheduler;
  private readonly log: (line: string) => void;

  constructor(
    private readonly deps: {
      apps: AppService;
      snapshots: SnapshotsService;
      backups?: BackupsService;
    },
    options: SchedulesOptions = {},
  ) {
    this.snapshotCron =
      options.snapshotCron === undefined
        ? DEFAULT_SNAPSHOT_CRON
        : options.snapshotCron;
    this.cleanupCron =
      options.cleanupCron === undefined
        ? DEFAULT_CLEANUP_CRON
        : options.cleanupCron;
    this.agentBackupCron =
      options.agentBackupCron === undefined
        ? DEFAULT_AGENT_BACKUP_CRON
        : options.agentBackupCron;
    this.schedule =
      options.schedule ??
      ((expression, handler) => Bun.cron(expression, handler));
    this.log = options.log ?? ((line: string) => console.log(line));
  }

  start(): void {
    if (this.snapshotCron !== null) {
      this.jobs.push(
        this.schedule(this.snapshotCron, () => this.runSnapshots()),
      );
      this.log(`SCHEDULES: snapshots on '${this.snapshotCron}'`);
    }
    if (this.cleanupCron !== null) {
      this.jobs.push(this.schedule(this.cleanupCron, () => this.runCleanup()));
      this.log(`SCHEDULES: cleanup on '${this.cleanupCron}'`);
    }
    if (this.deps.backups !== undefined && this.agentBackupCron !== null) {
      this.jobs.push(
        this.schedule(this.agentBackupCron, () => this.runAgentBackup()),
      );
      this.log(`SCHEDULES: agent backup on '${this.agentBackupCron}'`);
    }
  }

  stop(): void {
    for (const job of this.jobs.splice(0)) job.stop();
  }

  runSnapshots(): void {
    for (const app of this.deps.apps.list()) {
      for (const environment of ENVIRONMENT_NAMES) {
        try {
          const snapshot = this.deps.snapshots.create(app.id, {
            reason: "scheduled",
            environment,
          });
          this.log(
            `SCHEDULES: snapshot ${snapshot.id} for ${app.name}/${environment}: ${
              snapshot.files.length
            } SQLite file${snapshot.files.length === 1 ? "" : "s"}, ${snapshot.totalBytes} bytes`,
          );
        } catch (error) {
          this.log(
            `SCHEDULES: snapshot for ${app.name}/${environment} failed: ${errorMessage(error)}`,
          );
        }
      }
    }
  }

  runAgentBackup(): void {
    try {
      const backup = this.deps.backups!.create({ reason: "scheduled" });
      this.log(
        `SCHEDULES: agent backup ${backup.id} taken (${backup.totalBytes} bytes)`,
      );
    } catch (error) {
      this.log(`SCHEDULES: agent backup failed: ${errorMessage(error)}`);
    }
  }

  runCleanup(): void {
    try {
      const result = this.deps.snapshots.cleanup();
      if (result.pruned > 0 || result.orphans > 0) {
        this.log(
          `SCHEDULES: cleanup removed ${result.pruned} old snapshot${
            result.pruned === 1 ? "" : "s"
          } and ${result.orphans} orphan${result.orphans === 1 ? "" : "s"}`,
        );
      }
    } catch (error) {
      this.log(`SCHEDULES: cleanup failed: ${errorMessage(error)}`);
    }
  }
}
