import landing from "../landing/index.html";
import app from "../app/index.html";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";

const server = Bun.serve({
  hostname,
  port,
  routes: {
    "/": landing,
    "/app": app,
    "/app/*": app,
  },
});

console.log(`fixture listening on http://${hostname}:${server.port}`);
