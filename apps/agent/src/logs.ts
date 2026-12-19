import type { Database } from "bun:sqlite";
import { nowIso } from "./ids.ts";

interface LogRow {
  line: string;
}

export class LogService {
  constructor(private readonly db: Database) {}

  append(deploymentId: string, line: string): void {
    const stored = line.length > 8000 ? line.slice(0, 8000) : line;
    this.db
      .query(
        `INSERT INTO deployment_logs (deployment_id, line, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(deploymentId, stored, nowIso());
  }

  list(deploymentId: string): string[] {
    const rows = this.db
      .query(
        `SELECT line FROM (
           SELECT id, line FROM deployment_logs
           WHERE deployment_id = ? ORDER BY id DESC LIMIT 2000
         ) ORDER BY id ASC`,
      )
      .all(deploymentId) as LogRow[];
    return rows.map((row) => row.line);
  }
}
