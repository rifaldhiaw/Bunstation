import type { Database } from "bun:sqlite";
import { nowIso } from "./ids.ts";

interface LogRow {
  id: number;
  line: string;
}

export interface LogEntry {
  id: number;
  line: string;
}

export type LogListener = (entry: LogEntry) => void;

export class LogService {
  private readonly listeners = new Map<string, Set<LogListener>>();

  constructor(private readonly db: Database) {}

  append(deploymentId: string, line: string): void {
    const stored = line.length > 8000 ? line.slice(0, 8000) : line;
    const result = this.db
      .query(
        `INSERT INTO deployment_logs (deployment_id, line, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(deploymentId, stored, nowIso());
    const entry: LogEntry = {
      id: Number(result.lastInsertRowid),
      line: stored,
    };
    for (const listener of this.listeners.get(deploymentId) ?? []) {
      try {
        listener(entry);
      } catch (error) {
        console.error("[agent] log listener failed", error);
      }
    }
  }

  list(deploymentId: string): string[] {
    return this.listEntries(deploymentId).map((entry) => entry.line);
  }

  listEntries(
    deploymentId: string,
    options: { after?: number } = {},
  ): LogEntry[] {
    if (options.after !== undefined) {
      return this.db
        .query(
          `SELECT id, line FROM deployment_logs
           WHERE deployment_id = ? AND id > ?
           ORDER BY id ASC LIMIT 2000`,
        )
        .all(deploymentId, options.after) as LogRow[];
    }
    return this.db
      .query(
        `SELECT id, line FROM (
           SELECT id, line FROM deployment_logs
           WHERE deployment_id = ? ORDER BY id DESC LIMIT 2000
         ) ORDER BY id ASC`,
      )
      .all(deploymentId) as LogRow[];
  }

  subscribe(deploymentId: string, listener: LogListener): () => void {
    let listeners = this.listeners.get(deploymentId);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(deploymentId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.listeners.get(deploymentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(deploymentId);
    };
  }
}
