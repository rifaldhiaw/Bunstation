export {};

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  fetch() {
    return new Response("invalid plugin fixture");
  },
});

console.log(`fixture listening on http://${hostname}:${server.port}`);
