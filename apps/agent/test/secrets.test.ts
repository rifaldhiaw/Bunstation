import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretBox } from "../src/lib/secrets.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SecretBox", () => {
  test("encrypts and decrypts, and rejects tampering", () => {
    const box = SecretBox.ephemeral();
    const payload = box.encrypt("cloudflare-api-token");
    expect(payload).not.toContain("cloudflare-api-token");
    expect(box.decrypt(payload)).toBe("cloudflare-api-token");

    const parts = payload.split(":");
    parts[3] = `${parts[3]!.slice(0, -2)}AA`;
    expect(() => box.decrypt(parts.join(":"))).toThrow();
    expect(() => box.decrypt("not-a-secret")).toThrow();
  });

  test("creates a 32-byte key file with 0600 permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-secrets-"));
    dirs.push(dir);
    const path = join(dir, "nested", "secrets.key");

    const first = SecretBox.fromFile(path);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBe(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);

    chmodSync(path, 0o600);
    const second = SecretBox.fromFile(path);
    expect(second.decrypt(first.encrypt("hello"))).toBe("hello");
    expect(() =>
      second.decrypt(
        first.encrypt("hello").split(":").slice(0, 3).join(":") + ":AAAA",
      ),
    ).toThrow();
  });
});
