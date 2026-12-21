import { describe, expect, test } from "bun:test";
import type { EnvTemplate } from "@bunstation/shared";
import {
  appPublicUrl,
  draftsFromVars,
  generateSecret,
  isLocalhostValue,
  isPlaceholderValue,
  isSecretKey,
  isUrlKey,
  missingTemplateKeys,
  newEnvRow,
  optionalTemplateKeys,
  placeholderWarning,
  suggestedTemplateKeys,
  templateDefaultValue,
  templateRows,
  varsFromDrafts,
} from "../../ui/src/lib/env-template.ts";

const template: EnvTemplate = {
  file: ".env.example",
  detectedAt: "2026-01-01T00:00:00.000Z",
  gitSha: null,
  keys: [
    {
      key: "BETTER_AUTH_SECRET",
      defaultValue: "replace-with-a-secret",
      optional: false,
    },
    {
      key: "BETTER_AUTH_URL",
      defaultValue: "http://localhost:3000",
      optional: false,
    },
    {
      key: "LOG_LEVEL",
      defaultValue: "info",
      optional: false,
    },
    {
      key: "DATABASE_PATH",
      defaultValue: "./data/app.db",
      optional: true,
    },
  ],
};

describe("env template UI helpers", () => {
  test("splits suggested and optional keys and finds missing values", () => {
    expect(suggestedTemplateKeys(template).map((item) => item.key)).toEqual([
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "LOG_LEVEL",
    ]);
    expect(optionalTemplateKeys(template).map((item) => item.key)).toEqual([
      "DATABASE_PATH",
    ]);
    expect(missingTemplateKeys(template, []).map((item) => item.key)).toEqual([
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "LOG_LEVEL",
    ]);
    expect(
      missingTemplateKeys(template, [
        { key: "BETTER_AUTH_SECRET", value: "s".repeat(32) },
        { key: "BETTER_AUTH_URL", value: "" },
        { key: "LOG_LEVEL", value: "info" },
      ]).map((item) => item.key),
    ).toEqual(["BETTER_AUTH_URL"]);
  });

  test("classifies keys, placeholders and warnings", () => {
    expect(isSecretKey("BETTER_AUTH_SECRET")).toBe(true);
    expect(isSecretKey("API_KEY")).toBe(true);
    expect(isSecretKey("DATABASE_PATH")).toBe(false);
    expect(isUrlKey("BETTER_AUTH_URL")).toBe(true);
    expect(isUrlKey("CALLBACK_ORIGIN")).toBe(true);
    expect(isUrlKey("LOG_LEVEL")).toBe(false);
    expect(isPlaceholderValue("replace-with-a-secret")).toBe(true);
    expect(isPlaceholderValue("change-me")).toBe(true);
    expect(isPlaceholderValue("app-secret")).toBe(false);
    expect(isLocalhostValue("http://localhost:3000")).toBe(true);
    expect(isLocalhostValue("https://app.example.com")).toBe(false);
    expect(placeholderWarning("BETTER_AUTH_SECRET", "")).toContain("empty");
    expect(
      placeholderWarning("BETTER_AUTH_URL", "http://localhost:3000"),
    ).toContain("localhost");
    expect(placeholderWarning("API_TOKEN", "replace-me")).toContain(
      "placeholder",
    );
    expect(placeholderWarning("API_TOKEN", "short")).toContain("32");
    expect(placeholderWarning("LOG_LEVEL", "info")).toBeNull();
  });

  test("builds template defaults from the environment URL", () => {
    const url = appPublicUrl("gas-skd", "production", "example.com")!;
    expect(url).toBe("https://gas-skd.example.com");
    expect(appPublicUrl("gas-skd", "staging", "example.com")).toContain(
      "gas-skd-staging.example.com",
    );
    expect(appPublicUrl("gas-skd", "staging", "example.com", "www")).toBe(
      "https://www.example.com",
    );
    expect(appPublicUrl("gas-skd", "staging", null)).toBeNull();
    expect(templateDefaultValue(template.keys[0]!, url)).toBe("");
    expect(templateDefaultValue(template.keys[1]!, url)).toBe(url);
    expect(templateDefaultValue(template.keys[1]!, null)).toBe("");
    expect(templateDefaultValue(template.keys[2]!, null)).toBe("info");
    expect(templateDefaultValue(template.keys[3]!, url)).toBe("./data/app.db");
  });

  test("merges template rows without duplicating keys and generates secrets", () => {
    const rows = templateRows(template, "https://app.example.com", [
      newEnvRow("LOG_LEVEL", "debug"),
    ]);
    expect(rows.map((row) => row.key)).toEqual([
      "LOG_LEVEL",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
    ]);
    expect(rows[0]?.value).toBe("debug");
    expect(rows[1]?.value).toBe("");
    expect(rows[2]?.value).toBe("https://app.example.com");

    const vars = varsFromDrafts([
      newEnvRow("A", "1"),
      newEnvRow("", ""),
      newEnvRow("B", ""),
    ]);
    expect(vars).toEqual([
      { key: "A", value: "1" },
      { key: "B", value: "" },
    ]);
    expect(draftsFromVars(vars).map((row) => row.key)).toEqual(["A", "B"]);

    const first = generateSecret();
    const second = generateSecret();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(43);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
