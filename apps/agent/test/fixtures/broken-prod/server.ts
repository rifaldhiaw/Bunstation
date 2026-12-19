export {};

if ((process.env.APP_ENV ?? "") === "production") {
  throw new Error("intentional production failure");
}

const port = Number(process.env.PORT ?? "3000");
Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port,
  fetch: () =>
    Response.json({
      env: process.env.APP_ENV ?? null,
      releaseId: process.env.RELEASE_ID ?? null,
    }),
});
