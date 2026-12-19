import type { Database } from "bun:sqlite";
import {
  ENVIRONMENT_NAMES,
  isEnvironmentName,
  type App,
  type AppWithEnvironments,
  type ColorSlot,
  type Environment,
  type EnvironmentName,
} from "@bunstation/shared";
import { badRequest, conflict, HttpError, notFound } from "./errors.ts";
import { newId, nowIso } from "./ids.ts";
import { asRecord, getString } from "./validation.ts";

const APP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const GITHUB_REPO_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const APP_COLUMNS = `id, name, repo_url, root_directory, entry, health_path,
  staging_branch, tag_pattern, created_at`;
const ENVIRONMENT_COLUMNS = `id, app_id, name, port, release_id, active_color,
  blue_release_id, green_release_id, created_at, updated_at`;

interface AppRow {
  id: string;
  name: string;
  repo_url: string;
  root_directory: string | null;
  entry: string | null;
  health_path: string;
  staging_branch: string;
  tag_pattern: string;
  created_at: string;
}

interface EnvironmentRow {
  id: string;
  app_id: string;
  name: string;
  port: number;
  release_id: string | null;
  active_color: string;
  blue_release_id: string | null;
  green_release_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppServiceOptions {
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

    const repoRaw = getString(record, "repoUrl", { required: true })!
      .trim()
      .replace(/\/+$/, "");
    const repoMatch = GITHUB_REPO_RE.exec(repoRaw);
    if (!repoMatch) {
      throw badRequest(
        "repoUrl must be a GitHub URL like https://github.com/owner/repo",
        "INVALID_REPO_URL",
      );
    }
    const repoUrl = `https://github.com/${repoMatch[1]!}/${repoMatch[2]!}`;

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

    const healthPath = getString(record, "healthPath")?.trim() || "/";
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

    const stagingBranch = getString(record, "stagingBranch")?.trim() || "main";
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

    const tagPattern = getString(record, "tagPattern")?.trim() || "v*";
    if (tagPattern.length > 200 || /\s/.test(tagPattern)) {
      throw badRequest(
        "tagPattern must be a non-empty glob without whitespace",
        "INVALID_TAG_PATTERN",
      );
    }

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
      healthPath,
      stagingBranch,
      tagPattern,
      createdAt: now,
      environments: ENVIRONMENT_NAMES.map((environmentName, index) => ({
        id: newId(),
        appId,
        name: environmentName,
        port: ports[index]!,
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
            (id, name, repo_url, root_directory, entry, health_path, staging_branch, tag_pattern, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          app.id,
          app.name,
          app.repoUrl,
          app.rootDirectory,
          app.entry,
          app.healthPath,
          app.stagingBranch,
          app.tagPattern,
          app.createdAt,
        );
      for (const environment of app.environments) {
        this.db
          .query(
            `INSERT INTO environments
              (id, app_id, name, port, release_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            environment.id,
            environment.appId,
            environment.name,
            environment.port,
            environment.releaseId,
            environment.createdAt,
            environment.updatedAt,
          );
      }
    })();

    return app;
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
    healthPath: row.health_path,
    stagingBranch: row.staging_branch,
    tagPattern: row.tag_pattern,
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
    releaseId: row.release_id,
    activeColor: row.active_color === "green" ? "green" : "blue",
    blueReleaseId: row.blue_release_id,
    greenReleaseId: row.green_release_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
