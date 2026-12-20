import index from "./index.html";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  routes: {
    "/*": index,
  },
});

console.log(`fixture listening on http://${hostname}:${server.port}`);
