import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";

/**
 * Answers a request from a built static site directory: serves the file at the
 * path when it exists inside `root`, otherwise falls back to index.html for
 * paths without a file extension (SPA routes). Only reads inside `root`.
 */
export function staticFileResponse(root: string, request: Request): Response {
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
  const base = resolve(root);
  const candidate = normalize(join(base, pathname));
  if (candidate === base || candidate.startsWith(base + sep)) {
    if (isFile(candidate)) return new Response(Bun.file(candidate));
    const nestedIndex = join(candidate, "index.html");
    if (isFile(nestedIndex)) return new Response(Bun.file(nestedIndex));
  }
  const index = join(base, "index.html");
  if (hasExtension(pathname) || !existsSync(index)) {
    return new Response("Not Found", { status: 404 });
  }
  // React Router writes __spa-fallback.html when `/` was pre-rendered; use it
  // for unmatched routes instead of replaying the pre-rendered `/` document.
  const fallback =
    pathname !== "/" && existsSync(join(base, "__spa-fallback.html"))
      ? join(base, "__spa-fallback.html")
      : index;
  return new Response(Bun.file(fallback), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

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
