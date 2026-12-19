import { randomBytes, randomUUID } from "node:crypto";

export function newId(): string {
  return randomUUID();
}

export function newTokenParts(): {
  id: string;
  secret: string;
  token: string;
} {
  const id = randomBytes(9).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, token: `${id}.${secret}` };
}

export function nowIso(): string {
  return new Date().toISOString();
}
