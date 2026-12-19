import { Database } from "bun:sqlite";
import { join } from "node:path";

interface SqliteReport {
  ok: boolean;
  path?: string;
  error?: string;
}

const dataDir = process.env.DATA_DIR;
let sqlite: SqliteReport | null = null;

if (dataDir) {
  const dbPath = join(dataDir, "spike.sqlite");
  try {
    const db = new Database(dbPath, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 5000");
    db.run(
      "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    );
    db.query(
      "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    ).run("spike", "ok");
    const row = db.query("SELECT v FROM kv WHERE k = ?").get("spike") as {
      v: string;
    } | null;
    db.close();
    sqlite = { ok: row?.v === "ok", path: dbPath };
  } catch (error) {
    sqlite = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function spikeSample(): string {
  return "source";
}

const report = {
  ok: true,
  argv: process.argv,
  env: {
    SPIKE_ENV: process.env.SPIKE_ENV ?? null,
    SPIKE_DOTENV_ONLY: process.env.SPIKE_DOTENV_ONLY ?? null,
  },
  execPath: process.execPath,
  bunVersion: process.versions.bun,
  cwd: process.cwd(),
  sqlite,
  rssBytes: Math.round(process.memoryUsage().rss),
  fnToString: spikeSample.toString(),
};

console.log(JSON.stringify(report));
