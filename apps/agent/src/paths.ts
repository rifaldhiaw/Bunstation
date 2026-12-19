import { join } from "node:path";

export interface AppPaths {
  root: string;
  buildsDir: string;
  releasesDir: string;
  snapshotsDir: string;
  dataDir: string;
  envDir: string;
  logsDir: string;
}

export function appPaths(dataDir: string, appName: string): AppPaths {
  const root = join(dataDir, "apps", appName);
  return {
    root,
    buildsDir: join(root, "builds"),
    releasesDir: join(root, "releases"),
    snapshotsDir: join(root, "snapshots"),
    dataDir: join(root, "data"),
    envDir: join(root, "env"),
    logsDir: join(root, "logs"),
  };
}
