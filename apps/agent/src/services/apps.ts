import type { Database } from "bun:sqlite";
import {
  ENVIRONMENT_NAMES,
  isArtifactMode,
  isDeployMode,
  isEnvironmentName,
  parseGitHubRepoUrl,
  type App,
  type AppWithEnvironments,
  type ArtifactMode,
  type ColorSlot,
  type DeployMode,
  type Environment,
  type EnvironmentName,
} from "@bunstation/shared";
import { badRequest, conflict, HttpError, notFound } from "../lib/errors.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { asRecord, getBoolean, getString } from "../lib/validation.ts";

const APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const APP_COLUMNS = `id, name, repo_url, root_directory, entry, output_directory,
  health_path, staging_branch, artifact_mode, deploy_mode, start_script, created_at`;
const ENVIRONMENT_COLUMNS = `id, app_id, name, port, subdomain, release_id,
  active_color, blue_release_id, green_release_id, created_at, updated_at`;

interface AppRow {
  id: string;
  name: string;
  repo_url: string;
  root_directory: string | null;
  entry: string | null;
  output_directory: string | null;
  health_path: string;
  staging_branch: string;
  artifact_mode: string;
  deploy_mode: string;
  start_script: number;
  created_at: string;
}

interface EnvironmentRow {
  id: string;
  app_id: string;
  name: string;
  port: number;
  subdomain: string | null;
  release_id: string | null;
  active_color: string;
  blue_release_id: string | null;
  green_release_id: string | null;
  created_at: string;
  updated_at: string;
}

interface AppServiceOptions {
  portStart?: number;
  portEnd?: number;
}

export class AppService {
  private readonly portStart: number;
  private readonly portEnd: number;

  constructor(
    private readonly db: Database,
    options: AppServiceOptions = {},
  ) {
    this.portStart = options.portStart ?? 20000;
    this.portEnd = options.portEnd ?? 29999;
    if (
      !Number.isInteger(this.portStart) ||
      !Number.isInteger(this.portEnd) ||
      this.portStart < 1 ||
      this.portEnd > 45535 ||
      this.portStart > this.portEnd ||
      this.portEnd - this.portStart >= 10000
    ) {
      throw new Error(
        `Invalid app port range: ${this.portStart}-${this.portEnd} (leave room for blue/green ports +10000 and +20000)`,
      );
    }
  }

  create(input: unknown): AppWithEnvironments {
    const record = asRecord(input);
    const name = getString(record, "name", { required: true })!.trim();
    if (!APP_NAME_RE.test(name)) {
      throw badRequest(
        "name must be 1-40 lowercase letters, digits, or dashes, and start and end with a letter or digit",
        "INVALID_APP_NAME",
      );
    }
    if (name === "hooks") {
      throw badRequest(
        "The app name 'hooks' is reserved for the deploy API hostname.",
        "APP_NAME_RESERVED",
      );
    }
    if (name === "bunstation") {
      throw badRequest(
        "The app name 'bunstation' is reserved for the dashboard hostname.",
        "APP_NAME_RESERVED",
      );
    }

    const repo = parseGitHubRepoUrl(
      getString(record, "repoUrl", { required: true })!,
    );
    if (!repo) {
      throw badRequest(
        "repoUrl must be a GitHub URL like https://github.com/owner/repo",
        "INVALID_REPO_URL",
      );
    }
    const repoUrl = repo.url;

    const rootDirectory = normalizeRelativePath(
      getString(record, "rootDirectory"),
      "rootDirectory",
      "INVALID_ROOT_DIRECTORY",
    );
    const entry = normalizeRelativePath(
      getString(record, "entry"),
      "entry",
      "INVALID_ENTRY",
    );
    const outputDirectory = normalizeRelativePath(
      getString(record, "outputDirectory"),
      "outputDirectory",
      "INVALID_OUTPUT_DIRECTORY",
    );

    const healthPath = normalizeHealthPath(
      getString(record, "healthPath"),
      "/",
    );
    const stagingBranch = normalizeStagingBranch(
      getString(record, "stagingBranch"),
      "main",
    );
    const artifactMode = normalizeArtifactMode(
      getString(record, "artifactMode"),
      "source",
    );
    const deployMode = normalizeDeployMode(
      getString(record, "deployMode"),
      "push",
    );
    const startScript = getBoolean(record, "startScript", false);

    const existing = this.db
      .query("SELECT id FROM apps WHERE name = ?")
      .get(name) as { id: string } | null;
    if (existing) {
      throw conflict(`An app named '${name}' already exists`, "APP_EXISTS");
    }

    const appId = newId();
    const now = nowIso();
    const ports = this.allocatePorts(ENVIRONMENT_NAMES.length);
    const app: AppWithEnvironments = {
      id: appId,
      name,
      repoUrl,
      rootDirectory,
      entry,
      outputDirectory,
      healthPath,
      stagingBranch,
      artifactMode,
      deployMode,
      startScript,
      createdAt: now,
      environments: ENVIRONMENT_NAMES.map((environmentName, index) => ({
        id: newId(),
        appId,
        name: environmentName,
        port: ports[index]!,
        subdomain: null,
        releaseId: null,
        activeColor: "blue",
        blueReleaseId: null,
        greenReleaseId: null,
        createdAt: now,
        updatedAt: now,
      })),
    };

    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO apps
            (id, name, repo_url, root_directory, entry, output_directory,
             health_path, staging_branch, artifact_mode, deploy_mode,
             start_script, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          app.id,
          app.name,
          app.repoUrl,
          app.rootDirectory,
          app.entry,
          app.outputDirectory,
          app.healthPath,
          app.stagingBranch,
          app.artifactMode,
          app.deployMode,
          app.startScript ? 1 : 0,
          app.createdAt,
        );
      for (const environment of app.environments) {
        this.db
          .query(
            `INSERT INTO environments
              (id, app_id, name, port, subdomain, release_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            environment.id,
            environment.appId,
            environment.name,
            environment.port,
            environment.subdomain,
            environment.releaseId,
            environment.createdAt,
            environment.updatedAt,
          );
      }
    })();

    return app;
  }

  update(appId: string, input: unknown): AppWithEnvironments {
    const existing = this.findById(appId);
    if (!existing) throw notFound("App not found", "APP_NOT_FOUND");
    const record = asRecord(input);
    const rootDirectory = hasField(record, "rootDirectory")
      ? normalizeRelativePath(
          getString(record, "rootDirectory"),
          "rootDirectory",
          "INVALID_ROOT_DIRECTORY",
        )
      : existing.rootDirectory;
    const entry = hasField(record, "entry")
      ? normalizeRelativePath(
          getString(record, "entry"),
          "entry",
          "INVALID_ENTRY",
        )
      : existing.entry;
    const outputDirectory = hasField(record, "outputDirectory")
      ? normalizeRelativePath(
          getString(record, "outputDirectory"),
          "outputDirectory",
          "INVALID_OUTPUT_DIRECTORY",
        )
      : existing.outputDirectory;
    const healthPath = hasField(record, "healthPath")
      ? normalizeHealthPath(
          getString(record, "healthPath"),
          existing.healthPath,
        )
      : existing.healthPath;
    const stagingBranch = hasField(record, "stagingBranch")
      ? normalizeStagingBranch(
          getString(record, "stagingBranch"),
          existing.stagingBranch,
        )
      : existing.stagingBranch;
    const artifactMode = hasField(record, "artifactMode")
      ? normalizeArtifactMode(
          getString(record, "artifactMode"),
          existing.artifactMode,
        )
      : existing.artifactMode;
    const deployMode = hasField(record, "deployMode")
      ? normalizeDeployMode(
          getString(record, "deployMode"),
          existing.deployMode,
        )
      : existing.deployMode;
    const startScript = getBoolean(record, "startScript", existing.startScript);

    this.db
      .query(
        `UPDATE apps
         SET root_directory = ?, entry = ?, output_directory = ?,
             health_path = ?, staging_branch = ?, artifact_mode = ?,
             deploy_mode = ?, start_script = ?
         WHERE id = ?`,
      )
      .run(
        rootDirectory,
        entry,
        outputDirectory,
        healthPath,
        stagingBranch,
        artifactMode,
        deployMode,
        startScript ? 1 : 0,
        appId,
      );
    return this.get(appId);
  }

  list(): AppWithEnvironments[] {
    const rows = this.db
      .query(`SELECT ${APP_COLUMNS} FROM apps ORDER BY name ASC`)
      .all() as AppRow[];
    return rows.map((row) => ({
      ...mapApp(row),
      environments: this.listEnvironments(row.id),
    }));
  }

  get(appId: string): AppWithEnvironments {
    const app = this.findById(appId);
    if (!app) throw notFound("App not found", "APP_NOT_FOUND");
    return { ...app, environments: this.listEnvironments(appId) };
  }

  findById(appId: string): App | null {
    const row = this.db
      .query(`SELECT ${APP_COLUMNS} FROM apps WHERE id = ?`)
      .get(appId) as AppRow | null;
    return row ? mapApp(row) : null;
  }

  findByName(name: string): App | null {
    const row = this.db
      .query(`SELECT ${APP_COLUMNS} FROM apps WHERE name = ?`)
      .get(name) as AppRow | null;
    return row ? mapApp(row) : null;
  }

  findEnvironment(
    appId: string,
    environmentName: EnvironmentName,
  ): Environment | null {
    const row = this.db
      .query(
        `SELECT ${ENVIRONMENT_COLUMNS} FROM environments
         WHERE app_id = ? AND name = ?`,
      )
      .get(appId, environmentName) as EnvironmentRow | null;
    return row ? mapEnvironment(row) : null;
  }

  delete(appId: string): void {
    if (!this.findById(appId)) {
      throw notFound("App not found", "APP_NOT_FOUND");
    }
    this.db.query("DELETE FROM apps WHERE id = ?").run(appId);
  }

  recordProductionColor(
    appId: string,
    input: {
      activeColor: ColorSlot;
      releaseId: string | null;
      blueReleaseId: string | null;
      greenReleaseId: string | null;
    },
  ): void {
    this.db
      .query(
        `UPDATE environments
         SET release_id = ?, active_color = ?, blue_release_id = ?,
             green_release_id = ?, updated_at = ?
         WHERE app_id = ? AND name = 'production'`,
      )
      .run(
        input.releaseId,
        input.activeColor,
        input.blueReleaseId,
        input.greenReleaseId,
        nowIso(),
        appId,
      );
  }

  private allocatePorts(count: number): number[] {
    const taken = new Set(
      (
        this.db.query("SELECT port FROM environments").all() as Array<{
          port: number;
        }>
      ).map((row) => row.port),
    );
    const ports: number[] = [];
    for (
      let port = this.portStart;
      port <= this.portEnd && ports.length < count;
      port++
    ) {
      if (!taken.has(port)) {
        ports.push(port);
        taken.add(port);
      }
    }
    if (ports.length < count) {
      throw new HttpError(
        503,
        "NO_PORTS_AVAILABLE",
        `No free ports in range ${this.portStart}-${this.portEnd}`,
      );
    }
    return ports;
  }

  private listEnvironments(appId: string): Environment[] {
    const rows = this.db
      .query(
        `SELECT ${ENVIRONMENT_COLUMNS} FROM environments
         WHERE app_id = ? ORDER BY rowid ASC`,
      )
      .all(appId) as EnvironmentRow[];
    return rows.map(mapEnvironment);
  }
}

function hasField(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeHealthPath(value: string | null, fallback: string): string {
  const healthPath = value?.trim() || fallback;
  if (
    !healthPath.startsWith("/") ||
    /\s/.test(healthPath) ||
    healthPath.length > 200
  ) {
    throw badRequest(
      "healthPath must be an absolute path like /health",
      "INVALID_HEALTH_PATH",
    );
  }
  return healthPath;
}

function normalizeStagingBranch(
  value: string | null,
  fallback: string,
): string {
  const stagingBranch = value?.trim() || fallback;
  if (
    stagingBranch.length > 200 ||
    !BRANCH_RE.test(stagingBranch) ||
    stagingBranch.includes("..")
  ) {
    throw badRequest(
      "stagingBranch must be a plain git branch name",
      "INVALID_STAGING_BRANCH",
    );
  }
  return stagingBranch;
}

function normalizeArtifactMode(
  value: string | null,
  fallback: ArtifactMode,
): ArtifactMode {
  const mode = value?.trim() ?? "";
  if (mode === "") return fallback;
  if (!isArtifactMode(mode)) {
    throw badRequest(
      "artifactMode must be source, bundle, or aot",
      "INVALID_ARTIFACT_MODE",
    );
  }
  return mode;
}

function normalizeDeployMode(
  value: string | null,
  fallback: DeployMode,
): DeployMode {
  const mode = value?.trim() ?? "";
  if (mode === "") return fallback;
  if (!isDeployMode(mode)) {
    throw badRequest("deployMode must be push or ci", "INVALID_DEPLOY_MODE");
  }
  return mode;
}

function normalizeRelativePath(
  value: string | null,
  field: string,
  code: string,
): string | null {
  if (value === null) return null;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (trimmed === "") return null;
  if (trimmed.startsWith("/")) {
    throw badRequest(`${field} must be relative to the repository root`, code);
  }
  const parts = trimmed
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw badRequest(`${field} must stay inside the repository`, code);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function mapApp(row: AppRow): App {
  return {
    id: row.id,
    name: row.name,
    repoUrl: row.repo_url,
    rootDirectory: row.root_directory,
    entry: row.entry,
    outputDirectory: row.output_directory,
    healthPath: row.health_path,
    stagingBranch: row.staging_branch,
    artifactMode: isArtifactMode(row.artifact_mode)
      ? row.artifact_mode
      : "source",
    deployMode: isDeployMode(row.deploy_mode) ? row.deploy_mode : "push",
    startScript: row.start_script === 1,
    createdAt: row.created_at,
  };
}

function mapEnvironment(row: EnvironmentRow): Environment {
  const name: EnvironmentName = isEnvironmentName(row.name)
    ? row.name
    : "staging";
  return {
    id: row.id,
    appId: row.app_id,
    name,
    port: row.port,
    subdomain: row.subdomain,
    releaseId: row.release_id,
    activeColor: row.active_color === "green" ? "green" : "blue",
    blueReleaseId: row.blue_release_id,
    greenReleaseId: row.green_release_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
