import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { inferReleaseKind } from "./release-kind.ts";

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    repo_url TEXT NOT NULL,
    root_directory TEXT,
    entry TEXT,
    output_directory TEXT,
    health_path TEXT NOT NULL,
    staging_branch TEXT NOT NULL,
    artifact_mode TEXT NOT NULL DEFAULT 'source',
    deploy_mode TEXT NOT NULL DEFAULT 'push',
    start_script INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS releases (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    git_sha TEXT NOT NULL,
    git_ref TEXT NOT NULL,
    bun_version TEXT NOT NULL,
    artifact_path TEXT NOT NULL,
    artifact_kind TEXT NOT NULL DEFAULT 'source',
    start_script INTEGER NOT NULL DEFAULT 0,
    artifact_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS environments (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (name IN ('staging', 'production')),
    port INTEGER NOT NULL UNIQUE,
    subdomain TEXT,
    release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (app_id, name)
  )`,
  `CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
    ref TEXT NOT NULL,
    sha TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT,
    release_id TEXT REFERENCES releases(id) ON DELETE SET NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_app_env
    ON deployments (app_id, environment)`,
  `CREATE INDEX IF NOT EXISTS idx_deployments_status
    ON deployments (status)`,
  `CREATE TABLE IF NOT EXISTS deployment_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    line TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_deployment_logs_deployment
    ON deployment_logs (deployment_id, id)`,
  `CREATE TABLE IF NOT EXISTS deploy_tokens (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    ref_prefix TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS cloudflare (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    account_id TEXT NOT NULL,
    zone_id TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    tunnel_id TEXT NOT NULL,
    tunnel_name TEXT NOT NULL,
    tunnel_token_encrypted TEXT NOT NULL,
    api_token_encrypted TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_sync_at TEXT,
    last_sync_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS env_vars (
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
    key TEXT NOT NULL,
    value_encrypted TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (app_id, environment, key)
  )`,
  `CREATE TABLE IF NOT EXISTS env_templates (
    app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    keys_json TEXT NOT NULL,
    git_sha TEXT,
    detected_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    environment TEXT NOT NULL DEFAULT 'production',
    reason TEXT NOT NULL CHECK (reason IN ('manual', 'pre-production', 'pre-staging', 'pre-restore', 'scheduled')),
    release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
    files_json TEXT NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_snapshots_app
    ON snapshots (app_id)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS github (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    login TEXT NOT NULL,
    token_encrypted TEXT NOT NULL,
    webhook_secret_encrypted TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_sync_at TEXT,
    last_sync_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS custom_domains (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
    hostname TEXT NOT NULL UNIQUE,
    zone_id TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS github_webhooks (
    app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
    repo TEXT NOT NULL,
    hook_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

export function openDatabase(path: string): Database {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new Database(path, { create: true });
  if (path !== ":memory:") {
    db.run("PRAGMA journal_mode = WAL");
  }
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");

  for (const statement of SCHEMA) {
    db.run(statement);
  }

  ensureColumn(db, "cloudflare", "mode", "TEXT NOT NULL DEFAULT 'api'");
  ensureColumn(
    db,
    "cloudflare",
    "dashboard_access",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(db, "cloudflare", "dashboard_access_app_id", "TEXT");
  ensureColumn(db, "cloudflare", "dashboard_access_policy_id", "TEXT");
  ensureColumn(db, "cloudflare", "dashboard_subdomain", "TEXT");
  dropLegacyAppColumns(db);
  ensureColumn(db, "apps", "output_directory", "TEXT");
  ensureColumn(db, "apps", "artifact_mode", "TEXT NOT NULL DEFAULT 'source'");
  ensureColumn(db, "apps", "deploy_mode", "TEXT NOT NULL DEFAULT 'push'");
  ensureColumn(db, "apps", "start_script", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(
    db,
    "environments",
    "active_color",
    "TEXT NOT NULL DEFAULT 'blue'",
  );
  ensureColumn(db, "environments", "blue_release_id", "TEXT");
  ensureColumn(db, "environments", "green_release_id", "TEXT");
  ensureColumn(db, "environments", "subdomain", "TEXT");
  ensureColumn(db, "releases", "artifact_kind", "TEXT");
  ensureColumn(db, "releases", "start_script", "INTEGER NOT NULL DEFAULT 0");
  migrateReleaseKinds(db);
  migrateSnapshotReasons(db);
  ensureColumn(
    db,
    "snapshots",
    "environment",
    "TEXT NOT NULL DEFAULT 'production'",
  );

  return db;
}

function dropLegacyAppColumns(db: Database): void {
  const columns = db.query("PRAGMA table_info(apps)").all() as Array<{
    name: string;
  }>;
  if (columns.some((column) => column.name === "tag_pattern")) {
    db.run("ALTER TABLE apps DROP COLUMN tag_pattern");
  }
}

function migrateReleaseKinds(db: Database): void {
  const rows = db
    .query("SELECT id, artifact_path FROM releases WHERE artifact_kind IS NULL")
    .all() as Array<{ id: string; artifact_path: string }>;
  if (rows.length === 0) return;
  const update = db.query("UPDATE releases SET artifact_kind = ? WHERE id = ?");
  db.transaction(() => {
    for (const row of rows) {
      update.run(inferReleaseKind(row.artifact_path), row.id);
    }
  })();
}

function migrateSnapshotReasons(db: Database): void {
  const row = db
    .query(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'snapshots'",
    )
    .get() as { sql: string } | null;
  if (!row || row.sql.includes("'pre-staging'")) return;
  const existing = new Set(
    (
      db.query("PRAGMA table_info(snapshots)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
  );
  const columns = [
    "id",
    "app_id",
    "environment",
    "reason",
    "release_id",
    "files_json",
    "total_bytes",
    "created_at",
  ].filter((column) => existing.has(column));
  const list = columns.join(", ");
  db.transaction(() => {
    db.run(`CREATE TABLE snapshots_new (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      environment TEXT NOT NULL DEFAULT 'production',
      reason TEXT NOT NULL CHECK (reason IN ('manual', 'pre-production', 'pre-staging', 'pre-restore', 'scheduled')),
      release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
      files_json TEXT NOT NULL,
      total_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`);
    db.run(`INSERT INTO snapshots_new (${list}) SELECT ${list} FROM snapshots`);
    db.run("DROP TABLE snapshots");
    db.run("ALTER TABLE snapshots_new RENAME TO snapshots");
    db.run(
      "CREATE INDEX IF NOT EXISTS idx_snapshots_app ON snapshots (app_id)",
    );
  })();
}

function ensureColumn(
  db: Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
