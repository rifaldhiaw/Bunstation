import { badRequest, HttpError } from "./errors.ts";

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export async function readJson(
  request: Request,
  options: { optional?: boolean } = {},
): Promise<unknown> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw badRequest("Could not read request body", "INVALID_BODY");
  }

  if (text.trim() === "") {
    if (options.optional) return {};
    throw badRequest("Request body is required", "EMPTY_BODY");
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badRequest("Request body must be valid JSON", "INVALID_JSON");
  }
}

export function requireBearer(request: Request): string {
  const header = request.headers.get("authorization");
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

export type RouteHandler = (
  request: Request,
  params: Record<string, string>,
  url: URL,
) => Promise<Response> | Response;

interface Route {
  method: string;
  segments: string[];
  handler: RouteHandler;
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, handler: RouteHandler): this {
    this.routes.push({
      method: method.toUpperCase(),
      segments: splitPath(pattern),
      handler,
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
        return await route.handler(request, params, url);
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

function errorResponse(error: unknown): Response {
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
