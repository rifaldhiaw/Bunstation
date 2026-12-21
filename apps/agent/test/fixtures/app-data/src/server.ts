import { addNote, dataDir, dbPath, notes, rootDir } from "./server/db/index.ts";

export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/notes") {
      addNote(url.searchParams.get("text") ?? "");
      return Response.json({
        notes: notes(),
        rootDir,
        dataDir,
        dbPath,
        releaseId: process.env.RELEASE_ID ?? null,
      });
    }
    if (url.pathname !== "/") {
      return new Response("not found", { status: 404 });
    }
    return Response.json({
      notes: notes(),
      rootDir,
      dataDir,
      dbPath,
      releaseId: process.env.RELEASE_ID ?? null,
    });
  },
});

console.log(`app-data fixture listening on http://${hostname}:${server.port}`);
