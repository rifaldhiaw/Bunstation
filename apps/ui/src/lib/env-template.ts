import {
  RESERVED_ENV_KEYS,
  hostnameFor,
  type EnvironmentName,
  type EnvTemplate,
  type EnvTemplateKey,
  type EnvVar,
} from "@bunstation/shared";

export interface EnvDraftRow {
  id: number;
  key: string;
  value: string;
}

let rowCounter = 0;

export const RESERVED_ENV_SET: ReadonlySet<string> = new Set(RESERVED_ENV_KEYS);

export function newEnvRow(key = "", value = ""): EnvDraftRow {
  return { id: rowCounter++, key, value };
}

export function draftsFromVars(vars: EnvVar[]): EnvDraftRow[] {
  return vars.map((item) => newEnvRow(item.key, item.value));
}

export function varsFromDrafts(rows: EnvDraftRow[]): EnvVar[] {
  return rows
    .filter((row) => row.key.trim() !== "" || row.value !== "")
    .map((row) => ({ key: row.key.trim(), value: row.value }));
}

export function suggestedTemplateKeys(template: EnvTemplate): EnvTemplateKey[] {
  return template.keys.filter((item) => !item.optional);
}

export function optionalTemplateKeys(template: EnvTemplate): EnvTemplateKey[] {
  return template.keys.filter((item) => item.optional);
}

export function missingTemplateKeys(
  template: EnvTemplate,
  vars: EnvVar[],
): EnvTemplateKey[] {
  const values = new Map<string, string>();
  for (const item of vars) {
    if (item.key.trim() !== "" && item.value !== "") {
      values.set(item.key.trim(), item.value);
    }
  }
  return suggestedTemplateKeys(template).filter(
    (item) => !values.has(item.key),
  );
}

export function isSecretKey(key: string): boolean {
  return (
    /(SECRET|TOKEN|PASSWORD|PASS|PRIVATE_KEY|API_KEY|ACCESS_KEY)/i.test(key) ||
    /(^|_)KEY$/i.test(key)
  );
}

export function isUrlKey(key: string): boolean {
  return /(^|_)(URL|URI|ORIGIN)$/i.test(key) || /URL$/i.test(key);
}

export function isLocalhostValue(value: string): boolean {
  return /(localhost|127\.0\.0\.1|0\.0\.0\.0)/i.test(value);
}

export function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (/^(replace|change|your|example|placeholder|xxx|todo)/i.test(trimmed)) {
    return true;
  }
  if (
    /replace-with|change-me|change_me|your-|your_|placeholder/i.test(trimmed)
  ) {
    return true;
  }
  if (/^<.*>$/.test(trimmed) || /^\$\{.*\}$/.test(trimmed)) return true;
  if (/^x{3,}$/i.test(trimmed)) return true;
  return false;
}

export function placeholderWarning(key: string, value: string): string | null {
  if (value.trim() === "") {
    return isSecretKey(key)
      ? "Still empty; Generate fills a random secret."
      : null;
  }
  if (isLocalhostValue(value)) {
    return "Points at localhost; use this environment's public URL.";
  }
  if (isPlaceholderValue(value)) {
    return "Looks like the .env.example placeholder; replace it before deploying.";
  }
  if (isSecretKey(key) && value.length < 16) {
    return "Secrets should be at least 32 characters; Generate makes one.";
  }
  return null;
}

export function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function appPublicUrl(
  appName: string,
  environment: EnvironmentName,
  zoneName: string | null,
  subdomain: string | null = null,
): string | null {
  if (appName.trim() === "" || zoneName === null || zoneName === "") {
    return null;
  }
  return `https://${hostnameFor(appName, environment, zoneName, subdomain)}`;
}

export function templateDefaultValue(
  item: EnvTemplateKey,
  url: string | null,
): string {
  const value = item.defaultValue;
  if (isUrlKey(item.key)) {
    if (url !== null) return url;
    if (
      value !== null &&
      value !== "" &&
      !isLocalhostValue(value) &&
      !isPlaceholderValue(value)
    ) {
      return value;
    }
    return "";
  }
  if (value === null || value === "") return "";
  if (isPlaceholderValue(value)) {
    return isSecretKey(item.key) ? "" : value;
  }
  return value;
}

export function templateRows(
  template: EnvTemplate,
  url: string | null,
  existing: EnvDraftRow[],
): EnvDraftRow[] {
  const rows = [...existing];
  const present = new Set(
    rows.map((row) => row.key.trim()).filter((key) => key !== ""),
  );
  for (const item of suggestedTemplateKeys(template)) {
    if (present.has(item.key)) continue;
    rows.push(newEnvRow(item.key, templateDefaultValue(item, url)));
    present.add(item.key);
  }
  return rows;
}
