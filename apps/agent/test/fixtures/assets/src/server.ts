import path from "node:path";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";
const publik = path.join(import.meta.dir, "..", "public");
const note = path.join(import.meta.dir, "..", "data-files", "note.txt");

const server = Bun.serve({
  hostname,
  port,
  routes: {
    "/greeting": Bun.file(path.join(publik, "greeting.txt")),
    "/note": Bun.file(note),
    "/": () => Response.json({ ok: true }),
  },
});

console.log(`fixture listening on http://${hostname}:${server.port}`);
