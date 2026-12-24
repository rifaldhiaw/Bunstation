import type { Database } from "bun:sqlite";
import type { Release, ReleaseKind, VersionInfo } from "@bunstation/shared";
import { newId, nowIso } from "../lib/ids.ts";
import { inferReleaseKind, isReleaseKind } from "../lib/release-kind.ts";

export interface CreateReleaseInput {
  id?: string;
  appId: string;
  gitSha: string;
  gitRef: string;
  bunVersion: string;
  artifactPath: string;
  artifactKind: ReleaseKind;
  startScript: boolean;
  artifactBytes: number;
}

interface ReleaseRow {
  id: string;
  app_id: string;
  git_sha: string;
  git_ref: string;
  bun_version: string;
  artifact_path: string;
  artifact_kind: string | null;
  start_script: number;
  artifact_bytes: number;
  created_at: string;
}

const SELECT_COLUMNS = `id, app_id, git_sha, git_ref, bun_version,
  artifact_path, artifact_kind, start_script, artifact_bytes, created_at`;

export class ReleaseService {
  constructor(private readonly db: Database) {}

  create(input: CreateReleaseInput): Release {
    const id = input.id ?? newId();
    const createdAt = nowIso();

    this.db
      .query(
        `INSERT INTO releases
          (id, app_id, git_sha, git_ref, bun_version, artifact_path,
           artifact_kind, start_script, artifact_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.appId,
        input.gitSha,
        input.gitRef,
        input.bunVersion,
        input.artifactPath,
        input.artifactKind,
        input.startScript ? 1 : 0,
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
      artifactKind: input.artifactKind,
      startScript: input.startScript,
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

  prune(appId: string, options: { retain: number }): Release[] {
    if (!Number.isInteger(options.retain) || options.retain < 1) {
      throw new Error(
        `Release retention must be a positive integer: ${options.retain}`,
      );
    }
    const protectedRows = this.db
      .query(
        `SELECT release_id FROM environments
         WHERE app_id = ? AND release_id IS NOT NULL
         UNION
         SELECT release_id FROM deployments
         WHERE app_id = ? AND release_id IS NOT NULL
           AND status IN ('queued', 'building', 'activating')`,
      )
      .all(appId, appId) as Array<{ release_id: string }>;
    const protectedIds = new Set(protectedRows.map((row) => row.release_id));
    const stale = this.listByApp(appId).filter(
      (release, index) =>
        index >= options.retain && !protectedIds.has(release.id),
    );
    if (stale.length === 0) return [];

    this.db.transaction(() => {
      const remove = this.db.query("DELETE FROM releases WHERE id = ?");
      for (const release of stale) remove.run(release.id);
    })();
    return stale;
  }

  delete(releaseId: string): void {
    this.db.query("DELETE FROM releases WHERE id = ?").run(releaseId);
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
    artifactKind: isReleaseKind(row.artifact_kind)
      ? row.artifact_kind
      : inferReleaseKind(row.artifact_path),
    startScript: row.start_script === 1,
    artifactBytes: row.artifact_bytes,
    createdAt: row.created_at,
  };
}
