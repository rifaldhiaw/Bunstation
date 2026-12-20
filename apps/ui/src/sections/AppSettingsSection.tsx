import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  ARTIFACT_MODES,
  type AppWithEnvironments,
  type ArtifactMode,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { Dialog } from "../components/Dialog.tsx";
import { errorMessage } from "../lib/format.ts";

const ARTIFACT_LABELS: Record<ArtifactMode, string> = {
  source: "Source",
  bundle: "Bundled app.js",
  aot: "AOT program file",
};

interface AppSettingsSectionProps {
  app: AppWithEnvironments;
  onAppsChanged: () => Promise<AppWithEnvironments[]>;
}

export function AppSettingsSection({
  app,
  onAppsChanged,
}: AppSettingsSectionProps) {
  const [editOpen, setEditOpen] = useState(false);
  const [rootDirectory, setRootDirectory] = useState("");
  const [entry, setEntry] = useState("");
  const [outputDirectory, setOutputDirectory] = useState("");
  const [healthPath, setHealthPath] = useState("/");
  const [stagingBranch, setStagingBranch] = useState("main");
  const [artifactMode, setArtifactMode] = useState<ArtifactMode>("source");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editOpen) return;
    setRootDirectory(app.rootDirectory ?? "");
    setEntry(app.entry ?? "");
    setOutputDirectory(app.outputDirectory ?? "");
    setHealthPath(app.healthPath);
    setStagingBranch(app.stagingBranch);
    setArtifactMode(app.artifactMode);
    setError(null);
    setBusy(false);
  }, [editOpen, app]);

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateApp(app.id, {
        rootDirectory:
          rootDirectory.trim() === "" ? null : rootDirectory.trim(),
        entry: entry.trim() === "" ? null : entry.trim(),
        outputDirectory:
          outputDirectory.trim() === "" ? null : outputDirectory.trim(),
        healthPath: healthPath.trim() === "" ? "/" : healthPath.trim(),
        stagingBranch:
          stagingBranch.trim() === "" ? "main" : stagingBranch.trim(),
        artifactMode,
      });
      setEditOpen(false);
      await onAppsChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="sheet-section mt-26" aria-labelledby="settings-title">
      <div className="section-head">
        <div>
          <h2 id="settings-title" className="section-title">
            App settings
          </h2>
          <p className="section-note">
            How Bunstation builds {app.name} and checks that it is healthy.
            Changes apply to the next deploy.
          </p>
        </div>
        <button
          type="button"
          className="btn btn--quiet"
          onClick={() => setEditOpen(true)}
        >
          Edit settings
        </button>
      </div>
      <dl className="facts grid-cols-6 gap-16 card p-16 px-20 pb-18 lt-1020:grid-cols-2 lt-520:grid-cols-1 lt-520:gap-12">
        <SpecItem
          label="Root"
          value={app.rootDirectory ?? "Repository root"}
          mono={app.rootDirectory !== null}
        />
        <SpecItem
          label="Entry"
          value={
            app.entry ??
            (app.outputDirectory !== null
              ? "Served by Bunstation"
              : "Auto-detected")
          }
          mono={app.entry !== null}
        />
        <SpecItem
          label="Build output"
          value={app.outputDirectory ?? "None"}
          mono={app.outputDirectory !== null}
        />
        <SpecItem label="Artifact" value={ARTIFACT_LABELS[app.artifactMode]} />
        <SpecItem label="Health path" value={app.healthPath} mono />
        <SpecItem label="Staging branch" value={app.stagingBranch} mono />
      </dl>

      <Dialog
        open={editOpen}
        onClose={() => {
          if (!busy) setEditOpen(false);
        }}
        labelledBy="edit-app-settings-title"
        wide
      >
        <form
          className="dialog-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <header className="dialog-head">
            <h2 id="edit-app-settings-title" className="dialog-title">
              Settings for {app.name}
            </h2>
            <p className="dialog-note">
              The next deploy uses these. Running releases keep serving until
              then.
            </p>
          </header>

          <div className="dialog-body">
            <div className="grid grid-cols-2 gap-14 lt-640:grid-cols-1">
              <label className="field">
                <span className="field__label">Root directory</span>
                <input
                  className="field__input"
                  value={rootDirectory}
                  onChange={(event) => setRootDirectory(event.target.value)}
                  placeholder="apps/api"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  Optional folder inside the repo to build from.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Entry file</span>
                <input
                  className="field__input"
                  value={entry}
                  onChange={(event) => setEntry(event.target.value)}
                  placeholder="src/index.ts"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  Optional. Empty detects package.json or a common entry.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Build output</span>
                <input
                  className="field__input"
                  value={outputDirectory}
                  onChange={(event) => setOutputDirectory(event.target.value)}
                  placeholder="dist"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  Optional. Folder the build writes (dist, build/client).
                  Without an entry file, Nitro's .output or this folder is
                  served by Bunstation.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Health path</span>
                <input
                  className="field__input mono"
                  value={healthPath}
                  onChange={(event) => setHealthPath(event.target.value)}
                  placeholder="/"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  The path that must return 2xx before a deploy goes live.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Artifact</span>
                <select
                  className="field__input"
                  value={artifactMode}
                  onChange={(event) =>
                    setArtifactMode(event.target.value as ArtifactMode)
                  }
                >
                  {ARTIFACT_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {ARTIFACT_LABELS[mode]}
                    </option>
                  ))}
                </select>
                <span className="field__hint">
                  Source runs build output with the shared Bun (native modules,
                  relative files). Bundle ships one app.js; AOT compiles an
                  experimental program file.
                </span>
              </label>

              <label className="field">
                <span className="field__label">Staging branch</span>
                <input
                  className="field__input"
                  value={stagingBranch}
                  onChange={(event) => setStagingBranch(event.target.value)}
                  placeholder="main"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  GitHub pushes to this branch deploy to staging.
                </span>
              </label>
            </div>

            {error ? (
              <p className="form-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>

          <footer className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => setEditOpen(false)}
              disabled={busy}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? "Saving..." : "Save settings"}
            </button>
          </footer>
        </form>
      </Dialog>
    </section>
  );
}

function SpecItem({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={mono ? "mono" : "text-ink-2"}>{value}</dd>
    </div>
  );
}
