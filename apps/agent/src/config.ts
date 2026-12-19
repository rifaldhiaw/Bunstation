import { join, resolve } from "node:path";

export interface AgentConfig {
  hostname: string;
  managementPort: number;
  publicPort: number;
  dataDir: string;
  dbPath: string;
  uiDir?: string | null;
  webhookSecret?: string | null;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AgentConfig {
  const dataDir = resolve(env.BUNSTATION_DATA_DIR ?? ".data");
  const managementPort = parsePort(
    env.BUNSTATION_PORT,
    7777,
    "BUNSTATION_PORT",
  );
  const publicPort = parsePort(
    env.BUNSTATION_DEPLOY_PORT,
    7778,
    "BUNSTATION_DEPLOY_PORT",
  );

  if (managementPort === publicPort) {
    throw new Error(
      "BUNSTATION_PORT and BUNSTATION_DEPLOY_PORT must be different",
    );
  }

  return {
    hostname: env.BUNSTATION_HOST ?? "127.0.0.1",
    managementPort,
    publicPort,
    dataDir,
    dbPath: join(dataDir, "bunstation.db"),
    uiDir:
      env.BUNSTATION_UI_DIR !== undefined && env.BUNSTATION_UI_DIR.trim() !== ""
        ? resolve(env.BUNSTATION_UI_DIR)
        : null,
    webhookSecret:
      env.BUNSTATION_WEBHOOK_SECRET !== undefined &&
      env.BUNSTATION_WEBHOOK_SECRET !== ""
        ? env.BUNSTATION_WEBHOOK_SECRET
        : null,
  };
}

function parsePort(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`${name} must be a port number`);
  }
  const port = Number(value.trim());
  if (port < 0 || port > 65535) {
    throw new Error(`${name} must be between 0 and 65535`);
  }
  return port;
}
