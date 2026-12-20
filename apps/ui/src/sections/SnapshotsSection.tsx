import { useCallback, useEffect, useState } from "react";
import type {
  AppWithEnvironments,
  EnvironmentName,
  SnapshotInfo,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { Dialog } from "../components/Dialog.tsx";
import {
  environmentTitle,
  errorMessage,
  formatBytes,
  formatTime,
  shortId,
  snapshotReasonLabel,
} from "../lib/format.ts";

interface SnapshotsSectionProps {
  app: AppWithEnvironments;
}

export function SnapshotsSection({ app }: SnapshotsSectionProps) {
  const [snapshots, setSnapshots] = useState<SnapshotInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [creating, setCreating] = useState<EnvironmentName | null>(null);
  const [pendingRestore, setPendingRestore] = useState<SnapshotInfo | null>(
    null,
  );
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.snapshots(app.id);
      setSnapshots(data.snapshots);
      setLoadError(null);
    } catch (caught) {
      setLoadError(errorMessage(caught));
    }
  }, [app.id]);

  useEffect(() => {
    setSnapshots(null);
    setLoadError(null);
    setActionError(null);
    setNote(null);
    setCreating(null);
    setPendingRestore(null);
    setRestoring(false);
    setRestoreError(null);
    setBusyAction(null);
    void load();
  }, [load]);

  async function handleCreate(environment: EnvironmentName): Promise<void> {
    if (creating !== null) return;
    setCreating(environment);
    setActionError(null);
    setNote(null);
    try {
      const { snapshot } = await api.createSnapshot(app.id, environment);
      setSnapshots((current) => [
        snapshot,
        ...(current ?? []).filter((item) => item.id !== snapshot.id),
      ]);
      setNote(
        snapshot.files.length === 0
          ? `Snapshot ${shortId(snapshot.id)} taken of ${environmentTitle(environment)}; there were no SQLite databases.`
          : `Snapshot ${shortId(snapshot.id)} taken of ${environmentTitle(environment)}: ${
              snapshot.files.length
            } SQLite file${
              snapshot.files.length === 1 ? "" : "s"
            }, ${formatBytes(snapshot.totalBytes)}.`,
      );
      await load();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setCreating(null);
    }
  }

  async function handleDrill(snapshot: SnapshotInfo): Promise<void> {
    if (busyAction !== null) return;
    setBusyAction(`drill:${snapshot.id}`);
    setActionError(null);
    setNote(null);
    try {
      const { drill } = await api.drillSnapshot(app.id, snapshot.id);
      setNote(
        drill.files.length === 0
          ? `Drill passed for snapshot ${shortId(snapshot.id)}: no SQLite files to check.`
          : `Drill passed for snapshot ${shortId(snapshot.id)}: ${
              drill.files.length
            } SQLite file${
              drill.files.length === 1 ? "" : "s"
            } passed integrity_check.`,
      );
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpload(snapshot: SnapshotInfo): Promise<void> {
    if (busyAction !== null) return;
    setBusyAction(`upload:${snapshot.id}`);
    setActionError(null);
    setNote(null);
    try {
      const { upload } = await api.uploadSnapshot(app.id, snapshot.id);
      setNote(
        `Uploaded snapshot ${shortId(snapshot.id)} to ${upload.bucket} (${
          upload.keys.length
        } object${upload.keys.length === 1 ? "" : "s"}).`,
      );
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRestore(): Promise<void> {
    if (pendingRestore === null || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    setNote(null);
    try {
      const result = await api.restoreSnapshot(app.id, pendingRestore.id);
      setPendingRestore(null);
      setNote(
        result.restarted.length === 0
          ? `Restored snapshot ${shortId(result.snapshot.id)} to ${environmentTitle(result.snapshot.environment)}. Nothing was running, so nothing needed a restart.`
          : `Restored snapshot ${shortId(result.snapshot.id)} to ${environmentTitle(result.snapshot.environment)} and restarted ${result.restarted.join(" and ")}.`,
      );
    } catch (caught) {
      setRestoreError(errorMessage(caught));
    } finally {
      setRestoring(false);
      await load();
    }
  }

  return (
    <section className="sheet-section" aria-labelledby="snapshots-title">
      <div className="section-head">
        <div>
          <h2 id="snapshots-title" className="section-title">
            Data snapshots
          </h2>
          <p className="section-note">
            Copies of every <span className="mono">*.db</span> in one
            environment's <span className="mono">DATA_DIR</span>, taken with
            SQLite <span className="mono">VACUUM INTO</span> while the app runs.
            Bunstation takes one of production before it switches releases and
            keeps the last few. Restoring replaces that environment's databases
            and restarts it.
          </p>
        </div>
        <span className="confirm-group">
          {(["staging", "production"] as const).map((environment) => (
            <button
              key={environment}
              type="button"
              className="btn btn--quiet btn--small"
              onClick={() => void handleCreate(environment)}
              disabled={creating !== null || restoring}
            >
              {creating === environment
                ? `Snapshotting ${environmentTitle(environment)}...`
                : `Snapshot ${environmentTitle(environment)}`}
            </button>
          ))}
        </span>
      </div>

      {loadError ? (
        <ErrorBanner message={loadError} onRetry={() => void load()} />
      ) : null}

      {actionError ? (
        <p className="form-error" role="alert">
          {actionError}
        </p>
      ) : null}
      {note ? (
        <p className="env-saved" role="status">
          {note}
        </p>
      ) : null}

      {snapshots === null ? (
        loadError === null ? (
          <p className="loading-note">Reading snapshots...</p>
        ) : null
      ) : snapshots.length === 0 ? (
        <p className="empty-note">
          No snapshots yet. One is taken automatically before production
          switches releases, or take one now.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Snapshot</th>
                <th scope="col">Environment</th>
                <th scope="col">Taken</th>
                <th scope="col">SQLite files</th>
                <th scope="col">Size</th>
                <th scope="col" className="cell-actions">
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {snapshots.map((snapshot) => (
                <tr key={snapshot.id}>
                  <td>
                    <span className="cell-stack">
                      <span className="mono text-ink" title={snapshot.id}>
                        {shortId(snapshot.id)}
                      </span>
                      <span className="text-ink-2">
                        {snapshotReasonLabel(snapshot.reason)}
                      </span>
                    </span>
                  </td>
                  <td className="nowrap">
                    {environmentTitle(snapshot.environment)}
                  </td>
                  <td className="nowrap">{formatTime(snapshot.createdAt)}</td>
                  <td>
                    {snapshot.files.length === 0 ? (
                      <span className="text-ink-2">No SQLite files</span>
                    ) : (
                      <span className="cell-stack">
                        {snapshot.files.map((file) => (
                          <span key={file.path} className="mono text-ink-2">
                            {file.path}
                          </span>
                        ))}
                      </span>
                    )}
                  </td>
                  <td className="nowrap">{formatBytes(snapshot.totalBytes)}</td>
                  <td className="cell-actions">
                    <span className="confirm-group">
                      <button
                        type="button"
                        className="btn btn--quiet btn--small"
                        onClick={() => void handleDrill(snapshot)}
                        disabled={
                          busyAction !== null || restoring || creating !== null
                        }
                      >
                        {busyAction === `drill:${snapshot.id}`
                          ? "Drilling..."
                          : "Drill"}
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet btn--small"
                        onClick={() => void handleUpload(snapshot)}
                        disabled={
                          busyAction !== null || restoring || creating !== null
                        }
                      >
                        {busyAction === `upload:${snapshot.id}`
                          ? "Uploading..."
                          : "Upload"}
                      </button>
                      <button
                        type="button"
                        className="btn btn--quiet btn--small"
                        onClick={() => {
                          setRestoreError(null);
                          setPendingRestore(snapshot);
                        }}
                        disabled={restoring || creating !== null}
                      >
                        Restore
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog
        open={pendingRestore !== null}
        onClose={() => {
          if (!restoring) setPendingRestore(null);
        }}
        labelledBy="restore-snapshot-title"
      >
        {pendingRestore ? (
          <div className="dialog-form">
            <header className="dialog-head">
              <h2 id="restore-snapshot-title" className="dialog-title">
                Restore snapshot {shortId(pendingRestore.id)}?
              </h2>
              <p className="dialog-note">
                {pendingRestore.files.length === 0 ? (
                  <>
                    This snapshot has no SQLite files. Restoring removes every{" "}
                    <span className="mono">*.db</span> from{" "}
                    {environmentTitle(pendingRestore.environment)}{" "}
                    <span className="mono">DATA_DIR</span> and restarts it.
                  </>
                ) : (
                  <>
                    Every SQLite database in{" "}
                    {environmentTitle(pendingRestore.environment)}{" "}
                    <span className="mono">DATA_DIR</span> is replaced with the{" "}
                    {pendingRestore.files.length} file
                    {pendingRestore.files.length === 1 ? "" : "s"} from this
                    snapshot, and databases created since are removed. Only{" "}
                    {environmentTitle(pendingRestore.environment)} stops first
                    and starts again on its current release; the other
                    environment keeps running and keeps its data. The current
                    databases are saved as a pre-restore snapshot before
                    anything changes.
                  </>
                )}
              </p>
            </header>

            <div className="dialog-body">
              {restoreError ? (
                <p className="form-error" role="alert">
                  {restoreError}
                </p>
              ) : null}
            </div>

            <footer className="dialog-actions">
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => setPendingRestore(null)}
                disabled={restoring}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void handleRestore()}
                disabled={restoring}
              >
                {restoring ? "Restoring..." : "Restore data"}
              </button>
            </footer>
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}
