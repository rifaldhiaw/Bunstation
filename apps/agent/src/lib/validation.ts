import {
  isCommitSha,
  isEnvironmentName,
  isFullGitRef,
  type EnvironmentName,
} from "@bunstation/shared";
import { badRequest } from "./errors.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw badRequest("Request body must be a JSON object");
  }
  return value;
}

export function getString(
  record: Record<string, unknown>,
  key: string,
  options: { required?: boolean } = {},
): string | null {
  const value = record[key];
  if (value === undefined || value === null) {
    if (options.required) throw badRequest(`${key} is required`);
    return null;
  }
  if (typeof value !== "string") {
    throw badRequest(`${key} must be a string`);
  }
  if (options.required && value.trim() === "") {
    throw badRequest(`${key} is required`);
  }
  return value;
}

export function getBoolean(
  record: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const value = record[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw badRequest(`${key} must be a boolean`);
  }
  return value;
}

export function parseEnvironment(value: string): EnvironmentName {
  if (!isEnvironmentName(value)) {
    throw badRequest(
      "environment must be 'staging' or 'production'",
      "INVALID_ENVIRONMENT",
    );
  }
  return value;
}

export function parseRefAndSha(record: Record<string, unknown>): {
  ref: string;
  sha: string;
} {
  const ref = getString(record, "ref", { required: true })!.trim();
  if (!isFullGitRef(ref)) {
    throw badRequest(
      "ref must be a full git ref like refs/heads/main or refs/tags/v1.2.3",
      "INVALID_REF",
    );
  }

  const sha = getString(record, "sha", { required: true })!
    .trim()
    .toLowerCase();
  if (!isCommitSha(sha)) {
    throw badRequest("sha must be a 40-character commit SHA", "INVALID_SHA");
  }

  return { ref, sha };
}
