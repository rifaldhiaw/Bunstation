import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { RuntimeInfo } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { errorMessage } from "../lib/format.ts";

export function RuntimeView() {
  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const [installing, setInstalling] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.runtimes();
      setRuntimes(data.runtimes);
      setLoadError(null);
    } catch (caught) {
      setLoadError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const defaultRuntime = runtimes?.find((item) => item.default) ?? null;

  async function handleInstall(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (installing) return;
    const trimmed = version.trim();
    if (trimmed === "") {
      setActionError("Enter a Bun version like 1.6.0.");
      return;
    }
    setInstalling(true);
    setActionError(null);
    setNote(null);
    try {
      const { runtime } = await api.installRuntime(trimmed);
      setVersion("");
      setNote(
        `Installed Bun ${runtime.version}. New builds use it; existing releases keep the runtime they were built with.`,
      );
      await load();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setInstalling(false);
    }
  }

  async function handleRebuild(): Promise<void> {
    if (rebuilding || defaultRuntime === null) return;
    setRebuilding(true);
    setActionError(null);
    setNote(null);
    try {
      const { deployments } = await api.rebuildOnRuntime(
        defaultRuntime.version,
      );
      setNote(
        deployments.length === 0
          ? `Every app with a staging release already builds on Bun ${defaultRuntime.version}.`
          : `Queued ${deployments.length} staging rebuild${
              deployments.length === 1 ? "" : "s"
            } on Bun ${defaultRuntime.version}. The queue rebuilds each app with health checks; promote each release when it is live.`,
      );
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setRebuilding(false);
    }
  }

  async function handleRemove(target: string): Promise<void> {
    if (removing !== null) return;
    setRemoving(target);
    setActionError(null);
    setNote(null);
    try {
      await api.removeRuntime(target);
      setNote(`Removed Bun ${target}.`);
      await load();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="runtime-view">
      <header className="view-head">
        <h1 className="app-title">Runtime</h1>
        <p className="view-sub">
          Bun versions installed for builds. New builds use the build runtime;
          existing releases keep running on the version they were built with
          until you rebuild and promote them.
        </p>
      </header>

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

      <section
        className="sheet-section"
        aria-labelledby="install-runtime-title"
      >
        <div className="section-head">
          <div>
            <h2 id="install-runtime-title" className="section-title">
              Install a Bun version
            </h2>
            <p className="section-note">
              Downloads the release from GitHub with its SHA-256 checksum and
              installs it beside the other versions. The agent's own runtime is
              never replaced in place.
            </p>
          </div>
        </div>
        <form
          className="token-form"
          onSubmit={(event) => void handleInstall(event)}
        >
          <label className="field">
            <span className="field__label">Version</span>
            <input
              className="field__input mono"
              value={version}
              onChange={(event) => setVersion(event.target.value)}
              placeholder="1.6.0"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="field__hint">
              A Bun release like <span className="mono">1.6.0</span>. Old
              releases keep their runtime and rollbacks keep working.
            </span>
          </label>
          <div className="token-form__action">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={installing}
            >
              {installing
                ? "Installing (downloading Bun)..."
                : "Install runtime"}
            </button>
          </div>
        </form>
      </section>

      <section className="sheet-section" aria-labelledby="build-runtime-title">
        <div className="section-head">
          <div>
            <h2 id="build-runtime-title" className="section-title">
              Build runtime
            </h2>
            <p className="section-note">
              {defaultRuntime === null
                ? "Reading the build runtime..."
                : `New builds use Bun ${defaultRuntime.version} (${defaultRuntime.path}). Rebuilding starts the idle colour on the new runtime, checks health, flips production, and stops the old colour.`}
            </p>
          </div>
          <button
            type="button"
            className="btn btn--quiet btn--small"
            onClick={() => void handleRebuild()}
            disabled={rebuilding || defaultRuntime === null}
          >
            {rebuilding
              ? "Queueing rebuilds..."
              : defaultRuntime === null
                ? "Rebuild apps"
                : `Rebuild apps on Bun ${defaultRuntime.version}`}
          </button>
        </div>
      </section>

      <section className="sheet-section" aria-labelledby="runtimes-title">
        <div className="section-head">
          <div>
            <h2 id="runtimes-title" className="section-title">
              Installed runtimes
            </h2>
            <p className="section-note">
              A version can be removed only when no release uses it, no unit
              points at it, and it is not the agent's or the build runtime.
            </p>
          </div>
        </div>

        {runtimes === null ? (
          loadError === null ? (
            <p className="loading-note">Reading runtimes...</p>
          ) : null
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Path</th>
                  <th scope="col">Releases</th>
                  <th scope="col">Role</th>
                  <th scope="col" className="cell-actions">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {runtimes.map((runtime) => (
                  <tr key={runtime.version}>
                    <td>
                      <span className="mono cell-strong">
                        {runtime.version}
                      </span>
                    </td>
                    <td>
                      <span className="mono cell-soft">{runtime.path}</span>
                    </td>
                    <td className="nowrap">{runtime.releaseCount}</td>
                    <td>
                      <span className="cell-stack">
                        {runtime.default ? (
                          <span className="cell-strong">Build runtime</span>
                        ) : null}
                        {runtime.base ? (
                          <span className="cell-soft">Agent runtime</span>
                        ) : null}
                        {!runtime.default && !runtime.base ? (
                          <span className="cell-soft">Installed</span>
                        ) : null}
                      </span>
                    </td>
                    <td className="cell-actions">
                      {runtime.inUse ? (
                        <span className="cell-soft">In use</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--quiet btn--small"
                          onClick={() => void handleRemove(runtime.version)}
                          disabled={removing === runtime.version}
                        >
                          {removing === runtime.version
                            ? "Removing..."
                            : "Remove"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
