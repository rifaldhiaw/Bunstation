import { oc, type, type RouterContractClient } from "@orpc/contract";
import { openapi } from "@orpc/openapi";
import type { AppWithEnvironments, CreateAppInput } from "@bunstation/shared";

export type { CreateAppInput } from "@bunstation/shared";

export const contract = {
  health: oc
    .meta(openapi({ method: "GET", path: "/health" }))
    .output(type<{ ok: boolean; name: string; version: string }>()),
  apps: {
    list: oc
      .meta(openapi({ method: "GET", path: "/apps" }))
      .output(type<{ apps: AppWithEnvironments[] }>()),
    create: oc
      .meta(openapi({ method: "POST", path: "/apps", successStatus: 201 }))
      .input(type<CreateAppInput>())
      .output(type<{ app: AppWithEnvironments }>()),
  },
};

export type ApiContractClient = RouterContractClient<typeof contract>;

export function parseApiErrorBody(
  body: unknown,
): { code: string; message: string } | null {
  if (typeof body !== "object" || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code !== "string" || typeof record.message !== "string") {
    return null;
  }
  return { code: record.code, message: record.message };
}
