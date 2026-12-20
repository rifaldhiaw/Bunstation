export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch() {
    return Response.json({
      dir: import.meta.dir,
      publicDir: process.env.PUBLIC_DIR ?? null,
      appEnv: process.env.APP_ENV ?? null,
    });
  },
});

console.log(`packaged fixture listening on http://${hostname}:${server.port}`);
