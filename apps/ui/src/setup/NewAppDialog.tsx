import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { CreateAppInput } from "../lib/api.ts";
import type { AppWithEnvironments } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { Dialog } from "../components/Dialog.tsx";
import { errorMessage } from "../lib/format.ts";

interface NewAppDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (app: AppWithEnvironments) => void;
}

export function NewAppDialog({ open, onClose, onCreated }: NewAppDialogProps) {
  const [name, setName] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [rootDirectory, setRootDirectory] = useState("");
  const [entry, setEntry] = useState("");
  const [outputDirectory, setOutputDirectory] = useState("");
  const [healthPath, setHealthPath] = useState("/");
  const [stagingBranch, setStagingBranch] = useState("main");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setRepoUrl("");
    setRootDirectory("");
    setEntry("");
    setOutputDirectory("");
    setHealthPath("/");
    setStagingBranch("main");
    setError(null);
    setBusy(false);
  }, [open]);

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);

    const input: CreateAppInput = {
      name: name.trim(),
      repoUrl: repoUrl.trim(),
    };
    if (rootDirectory.trim() !== "") {
      input.rootDirectory = rootDirectory.trim();
    }
    if (entry.trim() !== "") input.entry = entry.trim();
    if (outputDirectory.trim() !== "") {
      input.outputDirectory = outputDirectory.trim();
    }
    if (healthPath.trim() !== "") input.healthPath = healthPath.trim();
    if (stagingBranch.trim() !== "") {
      input.stagingBranch = stagingBranch.trim();
    }

    try {
      const { app } = await api.createApp(input);
      onCreated(app);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="new-app-title" wide>
      <form
        className="dialog-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <header className="dialog-head">
          <h2 id="new-app-title" className="dialog-title">
            Add an app
          </h2>
          <p className="dialog-note">
            Bunstation builds from your repo when main is pushed, runs it on
            staging, and promotes the tested release to production from the
            dashboard.
          </p>
        </header>

        <div className="dialog-body">
          <div className="grid grid-cols-2 gap-14 lt-640:grid-cols-1">
            <label className="field">
              <span className="field__label">App name</span>
              <input
                className="field__input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="api"
                autoFocus
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field__hint">
                Lowercase letters, digits and dashes. Used for folders and
                process names.
              </span>
            </label>

            <label className="field">
              <span className="field__label">Repo URL</span>
              <input
                className="field__input"
                value={repoUrl}
                onChange={(event) => setRepoUrl(event.target.value)}
                placeholder="https://github.com/owner/repo"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field__hint">
                Public repos work without a token. Set BUNSTATION_GITHUB_TOKEN
                on the agent for private repos.
              </span>
            </label>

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
                Optional. Folder the build writes (dist, build/client). Without
                an entry file, Nitro's .output or this folder is served by
                Bunstation.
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
                GitHub pushes to this branch deploy to staging. Production is
                promoted in the dashboard.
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
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? "Creating app..." : "Create app"}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
