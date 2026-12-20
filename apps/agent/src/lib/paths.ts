import { join } from "node:path";

export interface AppPaths {
  buildsDir: string;
  releasesDir: string;
  snapshotsDir: string;
  dataDir: string;
  envDir: string;
}

export function appPaths(dataDir: string, appName: string): AppPaths {
  const root = join(dataDir, "apps", appName);
  return {
    buildsDir: join(root, "builds"),
    releasesDir: join(root, "releases"),
    snapshotsDir: join(root, "snapshots"),
    dataDir: join(root, "data"),
    envDir: join(root, "env"),
  };
}
