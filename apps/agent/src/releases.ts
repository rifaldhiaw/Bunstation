import type { Database } from "bun:sqlite";
import type { Release, VersionInfo } from "@bunstation/shared";
import { newId, nowIso } from "./ids.ts";

export interface CreateReleaseInput {
  id?: string;
  appId: string;
  gitSha: string;
  gitRef: string;
  bunVersion: string;
  artifactPath: string;
  artifactBytes: number;
}

interface ReleaseRow {
  id: string;
  app_id: string;
  git_sha: string;
  git_ref: string;
  bun_version: string;
  artifact_path: string;
  artifact_bytes: number;
  created_at: string;
}

const SELECT_COLUMNS = `id, app_id, git_sha, git_ref, bun_version,
  artifact_path, artifact_bytes, created_at`;

export class ReleaseService {
  constructor(private readonly db: Database) {}

  create(input: CreateReleaseInput): Release {
    const id = input.id ?? newId();
    const createdAt = nowIso();

    this.db
      .query(
        `INSERT INTO releases
          (id, app_id, git_sha, git_ref, bun_version, artifact_path, artifact_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.appId,
        input.gitSha,
        input.gitRef,
        input.bunVersion,
        input.artifactPath,
        input.artifactBytes,
        createdAt,
      );

    return {
      id,
      appId: input.appId,
      gitSha: input.gitSha,
      gitRef: input.gitRef,
      bunVersion: input.bunVersion,
      artifactPath: input.artifactPath,
      artifactBytes: input.artifactBytes,
      createdAt,
    };
  }

  get(releaseId: string): Release | null {
    const row = this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM releases WHERE id = ?`)
      .get(releaseId) as ReleaseRow | null;
    return row ? mapRelease(row) : null;
  }

  listByApp(appId: string): Release[] {
    const rows = this.db
      .query(
        `SELECT ${SELECT_COLUMNS} FROM releases
         WHERE app_id = ? ORDER BY rowid DESC`,
      )
      .all(appId) as ReleaseRow[];
    return rows.map(mapRelease);
  }

  listWithLiveState(appId: string): VersionInfo[] {
    const releases = this.listByApp(appId);
    if (releases.length === 0) return [];

    const envRows = this.db
      .query("SELECT name, release_id FROM environments WHERE app_id = ?")
      .all(appId) as Array<{ name: string; release_id: string | null }>;
    const stagingCurrent =
      envRows.find((row) => row.name === "staging")?.release_id ?? null;
    const productionCurrent =
      envRows.find((row) => row.name === "production")?.release_id ?? null;

    const liveRows = this.db
      .query(
        `SELECT environment, release_id FROM deployments
         WHERE app_id = ? AND status = 'live' AND release_id IS NOT NULL`,
      )
      .all(appId) as Array<{ environment: string; release_id: string }>;

    const stagingLive = new Set<string>();
    const productionLive = new Set<string>();
    for (const row of liveRows) {
      if (row.environment === "staging") stagingLive.add(row.release_id);
      if (row.environment === "production") {
        productionLive.add(row.release_id);
      }
    }
    if (stagingCurrent !== null) stagingLive.add(stagingCurrent);
    if (productionCurrent !== null) productionLive.add(productionCurrent);

    return releases.map((release) => ({
      ...release,
      stagingLive: stagingLive.has(release.id),
      productionLive: productionLive.has(release.id),
      stagingCurrent: release.id === stagingCurrent,
      productionCurrent: release.id === productionCurrent,
    }));
  }
}

function mapRelease(row: ReleaseRow): Release {
  return {
    id: row.id,
    appId: row.app_id,
    gitSha: row.git_sha,
    gitRef: row.git_ref,
    bunVersion: row.bun_version,
    artifactPath: row.artifact_path,
    artifactBytes: row.artifact_bytes,
    createdAt: row.created_at,
  };
}
