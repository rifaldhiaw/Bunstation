import { HttpError } from "./errors.ts";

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
