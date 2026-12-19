import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";
const dataDir = process.env.DATA_DIR ?? ".";
mkdirSync(dataDir, { recursive: true });

const db = new Database(join(dataDir, "app.db"), { create: true });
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

const server = Bun.serve({
  hostname,
  port,
  fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/notes") {
      insertNote.run(url.searchParams.get("text") ?? "");
    }
    return Response.json({
      notes: (listNotes.all() as Array<{ text: string }>).map(
        (row) => row.text,
      ),
      releaseId: process.env.RELEASE_ID ?? null,
    });
  },
});

console.log(`sqlite fixture listening on http://${hostname}:${server.port}`);
