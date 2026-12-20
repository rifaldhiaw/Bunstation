import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";
const publicDir = resolve(
  fileURLToPath(new URL("../public/", import.meta.url)),
);
const index = join(publicDir, "index.html");

const server = Bun.serve({
  hostname,
  port,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/hello") {
      return Response.json({
        ssr: true,
        releaseId: process.env.RELEASE_ID ?? null,
        publicDir: process.env.PUBLIC_DIR ?? null,
        bunVersion: process.versions.bun,
      });
    }
    const candidate = normalize(join(publicDir, url.pathname));
    if (candidate === publicDir || candidate.startsWith(publicDir + sep)) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return new Response(Bun.file(candidate));
      }
    }
    if (existsSync(index)) {
      return new Response(Bun.file(index), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
});

console.log(`nitro fixture listening on http://${hostname}:${server.port}`);
