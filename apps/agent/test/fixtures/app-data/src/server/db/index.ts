import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export const rootDir = path.join(import.meta.dir, "../../..");
export const dataDir = path.join(rootDir, "data");
mkdirSync(dataDir, { recursive: true });
export const dbPath = path.join(dataDir, "app.db");

const db = new Database(dbPath, { create: true });
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 5000");
db.run(
  `CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL
  )`,
);
const listNotes = db.query("SELECT text FROM notes ORDER BY id ASC");
const insertNote = db.query("INSERT INTO notes (text) VALUES (?)");

export function notes(): string[] {
  return (listNotes.all() as Array<{ text: string }>).map((row) => row.text);
}

export function addNote(text: string): void {
  insertNote.run(text);
}
