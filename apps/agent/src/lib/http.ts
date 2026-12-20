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

export interface RouteContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  input: unknown;
}

export type RouteHandler = (
  context: RouteContext,
) => Promise<unknown> | unknown;

interface Route {
  method: string;
  segments: string[];
  handler: RouteHandler;
  status: number;
}

export class Router {
  private readonly routes: Route[] = [];

  add(
    method: string,
    path: string,
    handler: RouteHandler,
    options: { status?: number } = {},
  ): this {
    this.routes.push({
      method: method.toUpperCase(),
      segments: splitPath(path),
      handler,
      status: options.status ?? 200,
    });
    return this;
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
  events: AsyncIterable<{ id: number; line: string }>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of events) {
          controller.enqueue(
            encoder.encode(
              `id: ${event.id}\ndata: ${JSON.stringify({ line: event.line })}\n\n`,
            ),
          );
        }
        controller.close();
      } catch (error) {
        console.error("[agent] log stream failed", error);
        controller.close();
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
