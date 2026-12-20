import { join } from "node:path";
import type { EnvironmentName } from "@bunstation/shared";

export interface AppPaths {
  appDir: string;
  buildsDir: string;
  releasesDir: string;
  snapshotsDir: string;
  /** App data root that holds every environment's DATA_DIR and snapshots cover. */
  dataDir: string;
  envDir: string;
}

export function appPaths(dataDir: string, appName: string): AppPaths {
  const root = join(dataDir, "apps", appName);
  return {
    appDir: root,
    buildsDir: join(root, "builds"),
    releasesDir: join(root, "releases"),
    snapshotsDir: join(root, "snapshots"),
    dataDir: join(root, "data"),
    envDir: join(root, "env"),
  };
}

export function envDataDir(
  paths: AppPaths,
  environment: EnvironmentName,
): string {
  return join(paths.dataDir, environment);
}
