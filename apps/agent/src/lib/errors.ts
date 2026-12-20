export { errorMessage } from "@bunstation/shared";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function badRequest(
  message: string,
  code = "INVALID_INPUT",
  details?: unknown,
): HttpError {
  return new HttpError(400, code, message, details);
}

export function notFound(message: string, code = "NOT_FOUND"): HttpError {
  return new HttpError(404, code, message);
}

export function conflict(message: string, code: string): HttpError {
  return new HttpError(409, code, message);
}
