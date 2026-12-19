import type { Database } from "bun:sqlite";
import type {
  AppWithEnvironments,
  Deployment,
  DeploymentStatus,
  DeploymentTrigger,
  EnvironmentName,
  SnapshotRestoreResult,
} from "@bunstation/shared";
import { newId, nowIso } from "./ids.ts";

export interface DeployContext {
  log: (line: string) => void;
  signal: AbortSignal;
}

export interface DeployRunResult {
  releaseId?: string | null;
}

export interface DeployRunner {
  run(deployment: Deployment, context: DeployContext): Promise<DeployRunResult>;
  applyEnvChange?(
    appId: string,
    environment: EnvironmentName,
  ): Promise<boolean>;
  restoreSnapshot?(
    appId: string,
    snapshotId: string,
  ): Promise<SnapshotRestoreResult>;
  restoreFrontDoors?(): void;
  afterAppDeleted?(app: AppWithEnvironments): Promise<void>;
}

export interface EnqueueDeployInput {
  appId: string;
  environment: EnvironmentName;
  ref: string;
  sha: string;
  trigger: DeploymentTrigger;
  releaseId?: string | null;
}

export interface DeployQueueOptions {
  onLog?: (deploymentId: string, line: string) => void;
  onFailed?: (deployment: Deployment) => void;
}

export interface ListDeploymentsFilter {
  appId?: string;
  environment?: EnvironmentName;
}

interface DeploymentRow {
  id: string;
  app_id: string;
  environment: string;
  ref: string;
  sha: string;
  trigger: string;
  status: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  release_id: string | null;
}

const SELECT_COLUMNS = `id, app_id, environment, ref, sha, trigger, status,
  created_at, started_at, finished_at, error, release_id`;

export class DeployQueue {
  private running = false;
  private processing = false;
  private loopPromise: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController = new AbortController();

  constructor(
    private readonly db: Database,
    private readonly runner: DeployRunner,
    private readonly options: DeployQueueOptions = {},
  ) {}

  enqueue(input: EnqueueDeployInput): Deployment {
    const id = newId();
    const createdAt = nowIso();

    this.db.transaction(() => {
      this.db
        .query(
          `UPDATE deployments
           SET status = 'superseded', finished_at = ?, error = 'Superseded by a newer deploy'
           WHERE app_id = ? AND environment = ? AND status = 'queued'`,
        )
        .run(createdAt, input.appId, input.environment);

      this.db
        .query(
          `INSERT INTO deployments
            (id, app_id, environment, ref, sha, trigger, status, created_at, started_at, finished_at, error, release_id)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, ?)`,
        )
        .run(
          id,
          input.appId,
          input.environment,
          input.ref,
          input.sha,
          input.trigger,
          createdAt,
          input.releaseId ?? null,
        );
    })();

    this.notify();

    const deployment = this.getDeployment(id);
    if (!deployment) throw new Error("Failed to read back enqueued deployment");
    return deployment;
  }

  getDeployment(id: string): Deployment | null {
    const row = this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM deployments WHERE id = ?`)
      .get(id) as DeploymentRow | null;
    return row ? mapDeployment(row) : null;
  }

  listDeployments(filter: ListDeploymentsFilter = {}): Deployment[] {
    const where: string[] = [];
    const params: string[] = [];

    if (filter.appId !== undefined) {
      where.push("app_id = ?");
      params.push(filter.appId);
    }
    if (filter.environment !== undefined) {
      where.push("environment = ?");
      params.push(filter.environment);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT ${SELECT_COLUMNS} FROM deployments ${whereSql}
         ORDER BY rowid DESC LIMIT 100`,
      )
      .all(...params) as DeploymentRow[];
    return rows.map(mapDeployment);
  }

  recoverInterrupted(): void {
    this.db
      .query(
        `UPDATE deployments
         SET status = 'failed', finished_at = ?, error = 'Interrupted by agent restart'
         WHERE status IN ('building', 'activating')`,
      )
      .run(nowIso());
  }

  async processNext(): Promise<boolean> {
    if (this.processing) return false;

    const deployment = this.claimNext();
    if (!deployment) return false;

    this.processing = true;
    try {
      const result = await this.runner.run(deployment, {
        log: (line) => this.options.onLog?.(deployment.id, line),
        signal: this.abortController.signal,
      });
      this.finishLive(deployment, result.releaseId ?? null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finishFailed(deployment.id, message);
      const failed = this.getDeployment(deployment.id);
      if (failed !== null && this.options.onFailed) {
        try {
          this.options.onFailed(failed);
        } catch (hookError) {
          console.error("[agent] deploy failed hook crashed", hookError);
        }
      }
    } finally {
      this.processing = false;
    }

    return true;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    if (!this.running && this.loopPromise === null) return;
    this.running = false;
    this.abortController.abort();
    this.notify();
    try {
      await this.loopPromise;
    } finally {
      this.loopPromise = null;
    }
  }

  private claimNext(): Deployment | null {
    return this.db.transaction((): Deployment | null => {
      const row = this.db
        .query(
          `SELECT ${SELECT_COLUMNS} FROM deployments
           WHERE status = 'queued' ORDER BY rowid ASC LIMIT 1`,
        )
        .get() as DeploymentRow | null;
      if (!row) return null;

      const startedAt = nowIso();
      this.db
        .query(
          "UPDATE deployments SET status = 'building', started_at = ? WHERE id = ?",
        )
        .run(startedAt, row.id);

      return {
        ...mapDeployment(row),
        status: "building",
        startedAt,
      };
    })();
  }

  private finishLive(deployment: Deployment, releaseId: string | null): void {
    const finishedAt = nowIso();
    this.db.transaction(() => {
      this.db
        .query(
          `UPDATE deployments
           SET status = 'live', finished_at = ?, error = NULL, release_id = ?
           WHERE id = ?`,
        )
        .run(finishedAt, releaseId, deployment.id);

      if (releaseId !== null) {
        this.db
          .query(
            `UPDATE environments SET release_id = ?, updated_at = ?
             WHERE app_id = ? AND name = ?`,
          )
          .run(releaseId, finishedAt, deployment.appId, deployment.environment);
      }
    })();
  }

  private finishFailed(deploymentId: string, message: string): void {
    const finishedAt = nowIso();
    const error = message.length > 4000 ? message.slice(0, 4000) : message;
    this.db
      .query(
        `UPDATE deployments
         SET status = 'failed', finished_at = ?, error = ?
         WHERE id = ?`,
      )
      .run(finishedAt, error, deploymentId);
  }

  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        const didWork = await this.processNext();
        if (!this.running) break;
        if (!didWork) await this.waitForWork();
      }
    } catch (error) {
      console.error("[agent] deploy queue loop crashed", error);
    } finally {
      this.running = false;
    }
  }

  private waitForWork(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
      this.wakeTimer = setTimeout(() => this.notify(), 1000);
    });
  }

  private notify(): void {
    if (this.wakeTimer !== null) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

function mapDeployment(row: DeploymentRow): Deployment {
  return {
    id: row.id,
    appId: row.app_id,
    environment: row.environment as EnvironmentName,
    ref: row.ref,
    sha: row.sha,
    trigger: row.trigger as DeploymentTrigger,
    status: row.status as DeploymentStatus,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
    releaseId: row.release_id,
  };
}
