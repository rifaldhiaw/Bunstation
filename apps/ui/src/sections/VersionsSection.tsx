import type { VersionInfo } from "@bunstation/shared";
import { formatTime, shortSha } from "../lib/format.ts";

interface VersionsSectionProps {
  versions: VersionInfo[] | null;
  onAction: (version: VersionInfo, action: "promote" | "rollback") => void;
}

export function VersionsSection({ versions, onAction }: VersionsSectionProps) {
  return (
    <section className="sheet-section">
      <div className="section-head">
        <div>
          <h2 className="section-title">Versions</h2>
          <p className="section-note">
            Built on main and first run on staging. Production only moves to a
            release that has been live on staging; promoting starts the same
            artifact without rebuilding.
          </p>
        </div>
      </div>

      {versions === null ? (
        <p className="loading-note">Reading versions...</p>
      ) : versions.length === 0 ? (
        <p className="empty-note">
          No releases yet. Deploy to staging to build the first one.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Built</th>
                <th scope="col">Staging</th>
                <th scope="col">Production</th>
                <th scope="col" className="cell-actions">
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {versions.map((version) => {
                let action: {
                  label: string;
                  kind: "promote" | "rollback";
                  primary: boolean;
                } | null = null;
                if (!version.productionCurrent) {
                  if (version.stagingCurrent) {
                    action = {
                      label: "Promote to production",
                      kind: "promote",
                      primary: true,
                    };
                  } else if (version.productionLive) {
                    action = {
                      label: "Roll back to this",
                      kind: "rollback",
                      primary: false,
                    };
                  } else if (version.stagingLive) {
                    action = {
                      label: "Promote to production",
                      kind: "promote",
                      primary: false,
                    };
                  }
                }

                return (
                  <tr key={version.id}>
                    <td>
                      <span className="cell-stack">
                        <span
                          className="mono cell-strong"
                          title={version.gitSha}
                        >
                          {shortSha(version.gitSha)}
                        </span>
                        <span className="mono cell-soft">{version.gitRef}</span>
                      </span>
                    </td>
                    <td className="nowrap">{formatTime(version.createdAt)}</td>
                    <td>
                      <VersionState
                        live={version.stagingLive}
                        current={version.stagingCurrent}
                      />
                    </td>
                    <td>
                      <VersionState
                        live={version.productionLive}
                        current={version.productionCurrent}
                      />
                    </td>
                    <td className="cell-actions">
                      {version.productionCurrent ? (
                        <span className="cell-soft">In production</span>
                      ) : action ? (
                        <button
                          type="button"
                          className={
                            action.primary
                              ? "btn btn--primary btn--small"
                              : "btn btn--quiet btn--small"
                          }
                          onClick={() => onAction(version, action.kind)}
                        >
                          {action.label}
                        </button>
                      ) : (
                        <span className="cell-soft">Not on staging</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function VersionState({ live, current }: { live: boolean; current: boolean }) {
  if (current) {
    return (
      <span className="status-inline">
        <span className="lamp" data-tone="live" aria-hidden="true" />
        <span className="status-text" data-tone="live">
          Live now
        </span>
      </span>
    );
  }
  if (live) return <span className="cell-soft">Live before</span>;
  return <span className="cell-soft">Not live</span>;
}
