export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";
const appName = process.env.APP_NAME ?? "hello";
const appEnv = process.env.APP_ENV ?? "development";

const server = Bun.serve({
  hostname,
  port,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response("ok");
    return new Response(`hello from ${appName} (${appEnv})\n`);
  },
});

console.log(`hello listening on http://${hostname}:${server.port}`);
