import { join } from "node:path";
import type { EnvironmentName } from "@bunstation/shared";

export interface AppPaths {
  buildsDir: string;
  releasesDir: string;
  snapshotsDir: string;
  /** Production's DATA_DIR, and the app data root that snapshots cover. */
  dataDir: string;
  /** Staging's DATA_DIR, nested under dataDir so snapshots cover it too. */
  stagingDataDir: string;
  envDir: string;
}

export function appPaths(dataDir: string, appName: string): AppPaths {
  const root = join(dataDir, "apps", appName);
  const appDataDir = join(root, "data");
  return {
    buildsDir: join(root, "builds"),
    releasesDir: join(root, "releases"),
    snapshotsDir: join(root, "snapshots"),
    dataDir: appDataDir,
    stagingDataDir: join(appDataDir, "staging"),
    envDir: join(root, "env"),
  };
}

export function envDataDir(
  paths: AppPaths,
  environment: EnvironmentName,
): string {
  return environment === "staging" ? paths.stagingDataDir : paths.dataDir;
}
