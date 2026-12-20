/**
 * Source of the built-in static/SPA server compiled for apps that set
 * `outputDirectory` and have no Bun entry file. It is written into the build
 * workspace at deploy time, compiled with `bun compile`, and serves the copied
 * build output from `PUBLIC_DIR` with an `index.html` fallback.
 */
export const STATIC_SERVER_SOURCE = `import { existsSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "127.0.0.1";
const publicDir = process.env.PUBLIC_DIR;
if (publicDir === undefined || publicDir === "") {
  console.error("PUBLIC_DIR is not set");
  process.exit(1);
}
const index = join(publicDir, "index.html");

const server = Bun.serve({
  hostname,
  port,
  fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    const candidate = normalize(join(publicDir, pathname));
    if (candidate === publicDir || candidate.startsWith(publicDir + sep)) {
      if (isFile(candidate)) return new Response(Bun.file(candidate));
    }
    if (hasExtension(pathname) || !existsSync(index)) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(Bun.file(index), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
});

console.log("static site listening on http://" + hostname + ":" + server.port);

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function hasExtension(pathname: string): boolean {
  const name = pathname.slice(pathname.lastIndexOf("/") + 1);
  return name.includes(".");
}
`;
