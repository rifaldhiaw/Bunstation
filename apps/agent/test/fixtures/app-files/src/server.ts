import { readFileSync } from "node:fs";

const journal = JSON.parse(
  readFileSync("drizzle/meta/_journal.json", "utf8"),
) as unknown;
const greeting = readFileSync("templates/greeting.txt", "utf8").trim();
const config = JSON.parse(readFileSync("config.json", "utf8")) as unknown;

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch() {
    return Response.json({ journal, greeting, config });
  },
});

console.log(`app-files fixture listening on http://${hostname}:${server.port}`);
