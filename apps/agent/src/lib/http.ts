import {
  API_PREFIX,
  type ApiRouteSpec,
  type ParamsOf,
  type RoutePath,
} from "@bunstation/shared";
import { HttpError } from "./errors.ts";
import { isRecord } from "./validation.ts";

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function requireBearer(headers: Headers): string {
  const header = headers.get("authorization");
  if (header === null) {
    throw new HttpError(401, "UNAUTHORIZED", "Missing Authorization header");
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || match[1]!.trim() === "") {
    throw new HttpError(
      401,
      "UNAUTHORIZED",
      "Authorization header must be a Bearer token",
    );
  }
  return match[1]!.trim();
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    const body: {
      error: { code: string; message: string; details?: unknown };
    } = { error: { code: error.code, message: error.message } };
    if (error.details !== undefined) {
      body.error.details = error.details;
    }
    return jsonResponse(body, error.status);
  }

  console.error("[agent] unhandled request error", error);
  return jsonResponse(
    {
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    },
    500,
  );
}

export interface RouteContext<E extends ApiRouteSpec, Path extends string> {
  request: Request;
  url: URL;
  params: E extends { params: infer P } ? P : ParamsOf<Path>;
  input: unknown;
}

type HandlerResult<E extends ApiRouteSpec> = E extends { response: infer R }
  ? R extends void
    ? void | Response
    : R | Response
  : never;

export type RouteHandler<K extends string, E extends ApiRouteSpec> = (
  context: RouteContext<E, RoutePath<K>>,
) => Promise<HandlerResult<E>> | HandlerResult<E>;

type RouteValue<K extends string, E extends ApiRouteSpec> = E extends {
  status: infer Status;
}
  ? { status: Status; handler: RouteHandler<K, E> }
  : RouteHandler<K, E>;

export type RouteTable<Routes> = {
  [K in keyof Routes & string]: Routes[K] extends ApiRouteSpec
    ? RouteValue<K, Routes[K]>
    : never;
};

export function createRouter<Routes>(table: RouteTable<Routes>): Router {
  return new Router(table as unknown as Record<string, ErasedRouteValue>);
}

interface ErasedContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  input: unknown;
}

type ErasedHandler = (context: ErasedContext) => unknown;

type ErasedRouteValue =
  ErasedHandler | { status: number; handler: ErasedHandler };

interface Route {
  method: string;
  segments: string[];
  handler: ErasedHandler;
  status: number;
}

export class Router {
  private readonly routes: Route[] = [];

  constructor(table: Record<string, ErasedRouteValue>) {
    for (const [key, value] of Object.entries(table)) {
      const separator = key.indexOf(" ");
      const path = key.slice(separator + 1);
      const entry =
        typeof value === "function" ? { handler: value, status: 200 } : value;
      this.routes.push({
        method: key.slice(0, separator).toUpperCase(),
        segments: splitPath(`${API_PREFIX}${path}`),
        handler: entry.handler,
        status: entry.status,
      });
    }
  }

  async handle(request: Request): Promise<Response> {
    let url: URL;
    let pathSegments: string[];
    try {
      url = new URL(request.url);
      pathSegments = splitPath(url.pathname).map(decodeURIComponent);
    } catch {
      return jsonResponse(
        { error: { code: "INVALID_PATH", message: "Invalid request path" } },
        400,
      );
    }

    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, pathSegments);
      if (params === null) continue;
      pathMatched = true;
      if (route.method !== request.method) continue;

      try {
        assertSameOrigin(request, url, route.method);
        const input = await parseInput(request, url, params, route.method);
        const result = await route.handler({ request, url, params, input });
        if (result instanceof Response) return result;
        if (route.status === 204) return new Response(null, { status: 204 });
        return jsonResponse(result, route.status);
      } catch (error) {
        return errorResponse(error);
      }
    }

    if (pathMatched) {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: `${request.method} is not allowed for ${url.pathname}`,
          },
        },
        405,
      );
    }

    return jsonResponse(
      { error: { code: "NOT_FOUND", message: "Not found" } },
      404,
    );
  }
}

export function sseResponse(
  events: AsyncIterable<{ id?: string | number; line: string }>,
): Response {
  const encoder = new TextEncoder();
  const iterator = events[Symbol.asyncIterator]();
  let finished = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      let next: IteratorResult<{ id?: string | number; line: string }>;
      try {
        next = await iterator.next();
      } catch (error) {
        if (finished) return;
        finished = true;
        console.error("[agent] log stream failed", error);
        try {
          controller.close();
        } catch {
          // The client closed the stream first.
        }
        return;
      }
      if (finished) return;
      if (next.done) {
        finished = true;
        controller.close();
        return;
      }
      const event = next.value;
      const idLine = event.id === undefined ? "" : `id: ${event.id}\n`;
      try {
        controller.enqueue(
          encoder.encode(
            `${idLine}data: ${JSON.stringify({ line: event.line })}\n\n`,
          ),
        );
      } catch {
        finished = true;
      }
    },
    async cancel() {
      if (finished) return;
      finished = true;
      try {
        await iterator.return?.();
      } catch {
        // The event source already closed.
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function assertSameOrigin(request: Request, url: URL, method: string): void {
  if (!MUTATING_METHODS.has(method)) return;
  const origin = request.headers.get("origin");
  if (origin === null) return;
  if (origin !== url.origin && !sameHostHttps(origin, url)) {
    throw new HttpError(
      403,
      "CROSS_ORIGIN",
      "Cross-origin requests are not allowed for this endpoint",
    );
  }
}

/**
 * The dashboard can be reached at https://<host> behind Cloudflare Access,
 * which terminates TLS and proxies to the loopback listener over http while
 * keeping the Host header. Accept that https upgrade for the same host only;
 * any other origin still fails the check.
 */
function sameHostHttps(origin: string, url: URL): boolean {
  if (url.protocol !== "http:") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && parsed.host === url.host;
}

async function parseInput(
  request: Request,
  url: URL,
  params: Record<string, string>,
  method: string,
): Promise<unknown> {
  let body: unknown = undefined;
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const text = await request.text();
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        throw new HttpError(
          400,
          "INVALID_JSON",
          "Request body must be valid JSON",
        );
      }
    }
  }

  const merged: Record<string, unknown> = {};
  if (isRecord(body)) Object.assign(merged, body);
  for (const [key, value] of url.searchParams) {
    if (!(key in merged)) merged[key] = value;
  }
  for (const [key, value] of Object.entries(params)) {
    merged[key] = value;
  }
  if (Object.keys(merged).length > 0) return merged;
  return body;
}

function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function matchSegments(
  pattern: string[],
  path: string[],
): Record<string, string> | null {
  if (pattern.length !== path.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < pattern.length; index++) {
    const expected = pattern[index]!;
    const actual = path[index]!;
    if (expected.startsWith(":")) {
      if (actual.length === 0) return null;
      params[expected.slice(1)] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}
