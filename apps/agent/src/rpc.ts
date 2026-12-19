import { contract } from "@bunstation/api";
import { getOpenAPIMeta } from "@orpc/openapi";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import {
  COMMON_ERROR_STATUSES,
  implement,
  ORPCError,
  walkProcedureContractsSync,
} from "@orpc/server";
import { HttpError } from "./errors.ts";
import type { AgentCore } from "./server.ts";
import { AGENT_NAME, AGENT_VERSION } from "./version.ts";

export const API_PREFIX = "/api/v1";

const API_ERROR_STATUSES: Record<string, number> = {
  ...COMMON_ERROR_STATUSES,
  APP_EXISTS: 409,
  APP_NOT_FOUND: 404,
  INVALID_APP_NAME: 400,
  INVALID_REPO_URL: 400,
  INVALID_ROOT_DIRECTORY: 400,
  INVALID_ENTRY: 400,
  INVALID_HEALTH_PATH: 400,
  INVALID_STAGING_BRANCH: 400,
  INVALID_TAG_PATTERN: 400,
  EMPTY_BODY: 400,
  INVALID_JSON: 400,
  INVALID_INPUT: 400,
};

interface ApiRoute {
  method: string;
  pattern: RegExp;
}

const API_ROUTES = buildApiRoutes();

export function buildOpenApiHandler(core: AgentCore): OpenAPIHandler<object> {
  const implementer = implement(contract);
  const router = implementer.router({
    health: implementer.health.handler(() => ({
      ok: true,
      name: AGENT_NAME,
      version: AGENT_VERSION,
    })),
    apps: {
      list: implementer.apps.list.handler(() => ({ apps: core.apps.list() })),
      create: implementer.apps.create.handler(async ({ input }) => {
        if (input === undefined) {
          throw new HttpError(400, "EMPTY_BODY", "Request body is required");
        }
        const app = core.apps.create(input);
        await core.cloudflare.trySync();
        return { app };
      }),
    },
  });

  return new OpenAPIHandler(router, {
    errorStatuses: API_ERROR_STATUSES,
    errorResponseBodyEncoder: (error) => ({
      error: { code: error.code, message: error.message },
    }),
    interceptors: [
      async ({ next }) => {
        try {
          return await next();
        } catch (error) {
          throw mapApiError(error);
        }
      },
    ],
    routingInterceptors: [
      async ({ next, request }) => {
        const result = await next();
        if (result.matched) return result;
        const pathname = request.url.split(/[?#]/)[0] ?? "/";
        if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
          return result;
        }
        const relative = pathname.slice(API_PREFIX.length) || "/";
        const matches = API_ROUTES.filter((route) =>
          route.pattern.test(relative),
        );
        if (
          matches.length === 0 ||
          matches.some((route) => route.method === request.method)
        ) {
          return result;
        }
        return {
          matched: true,
          response: {
            status: 405,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: {
              error: {
                code: "METHOD_NOT_ALLOWED",
                message: `${request.method} is not allowed for ${pathname}`,
              },
            },
          },
        };
      },
    ],
  });
}

function buildApiRoutes(): ApiRoute[] {
  const routes: ApiRoute[] = [];
  walkProcedureContractsSync(contract, (procedure) => {
    const meta = getOpenAPIMeta(procedure);
    routes.push({
      method: meta?.method ?? "POST",
      pattern: pathPattern(meta?.path ?? "/"),
    });
  });
  return routes;
}

function pathPattern(path: string): RegExp {
  const source = path
    .split(/(\{\+[A-Za-z0-9_-]+\}|\{[A-Za-z0-9_-]+\})/g)
    .map((part) => {
      if (/^\{\+[A-Za-z0-9_-]+\}$/.test(part)) return ".+";
      if (/^\{[A-Za-z0-9_-]+\}$/.test(part)) return "[^/]+";
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`);
}

function mapApiError(error: unknown): unknown {
  if (error instanceof HttpError) {
    return new ORPCError(error.code, { message: error.message });
  }
  if (error instanceof ORPCError && error.code === "BAD_REQUEST") {
    const cause = error.cause;
    if (cause instanceof SyntaxError) {
      return new ORPCError("INVALID_JSON", {
        message: "Request body must be valid JSON",
      });
    }
    if (isValidationError(cause) && cause.invalidData === undefined) {
      return new ORPCError("EMPTY_BODY", {
        message: "Request body is required",
      });
    }
  }
  return error;
}

function isValidationError(value: unknown): value is { invalidData: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { name?: unknown }).name === "ValidationError" &&
    "invalidData" in value
  );
}
