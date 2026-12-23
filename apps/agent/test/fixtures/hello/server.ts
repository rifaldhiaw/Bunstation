export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch() {
    return Response.json({
      app: process.env.APP_NAME ?? null,
      cwd: process.cwd(),
      env: process.env.APP_ENV ?? null,
      host: process.env.HOST ?? null,
      port: process.env.PORT ?? null,
      dataDir: process.env.DATA_DIR ?? null,
      gitSha: process.env.GIT_SHA ?? null,
      releaseId: process.env.RELEASE_ID ?? null,
      custom: process.env.CUSTOM_KEY ?? null,
      bunVersion: process.versions.bun,
    });
  },
});

console.log(`fixture listening on http://${hostname}:${server.port}`);
