export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch() {
    return Response.json({
      runner: "start-script",
      bun: typeof Bun !== "undefined",
      releaseId: process.env.RELEASE_ID ?? null,
      cwd: process.cwd(),
    });
  },
});

console.log(`script server listening on http://${hostname}:${server.port}`);
