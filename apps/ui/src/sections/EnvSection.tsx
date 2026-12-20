import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppEnv,
  AppWithEnvironments,
  EnvironmentName,
  EnvVar,
} from "@bunstation/shared";
import { api, ApiError } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { environmentTitle, errorMessage } from "../lib/format.ts";

interface EnvSectionProps {
  app: AppWithEnvironments;
}

interface DraftRow {
  id: number;
  key: string;
  value: string;
}

const ENVIRONMENTS: readonly EnvironmentName[] = ["staging", "production"];
const RESERVED_KEYS =
  "PORT, HOST, DATA_DIR, APP_NAME, APP_ENV, GIT_SHA, RELEASE_ID, NODE_ENV, HOME and PATH";

let draftCounter = 0;

function toDrafts(vars: EnvVar[]): DraftRow[] {
  return vars.map((item) => ({
    id: draftCounter++,
    key: item.key,
    value: item.value,
  }));
}

export function EnvSection({ app }: EnvSectionProps) {
  const [environment, setEnvironment] = useState<EnvironmentName>("staging");
  const [env, setEnv] = useState<AppEnv | null>(null);
  const [drafts, setDrafts] = useState<Record<EnvironmentName, DraftRow[]>>({
    staging: [],
    production: [],
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async (): Promise<AppEnv | null> => {
    try {
      const data = await api.env(app.id);
      setEnv(data.env);
      setDrafts({
        staging: toDrafts(data.env.staging),
        production: toDrafts(data.env.production),
      });
      setLoadError(null);
      return data.env;
    } catch (caught) {
      setLoadError(errorMessage(caught));
      return null;
    }
  }, [app.id]);

  useEffect(() => {
    setEnvironment("staging");
    setEnv(null);
    setDrafts({ staging: [], production: [] });
    setLoadError(null);
    setSaveError(null);
    setSavedNote(null);
    setSaving(false);
    void reload();
  }, [reload]);

  const rows = drafts[environment];

  function setRows(updater: (current: DraftRow[]) => DraftRow[]): void {
    setDrafts((current) => ({
      ...current,
      [environment]: updater(current[environment]),
    }));
    setSavedNote(null);
  }

  function selectEnvironment(next: EnvironmentName): void {
    if (saving || next === environment) return;
    setEnvironment(next);
    setSaveError(null);
    setSavedNote(null);
  }

  function addRow(): void {
    setRows((current) => [
      ...current,
      { id: draftCounter++, key: "", value: "" },
    ]);
  }

  function removeRow(id: number): void {
    setRows((current) => current.filter((row) => row.id !== id));
  }

  function updateRow(
    id: number,
    patch: Partial<Pick<DraftRow, "key" | "value">>,
  ): void {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving || env === null) return;
    setSaveError(null);
    setSavedNote(null);

    const rowsToSave = drafts[environment].filter(
      (row) => row.key.trim() !== "" || row.value !== "",
    );
    if (rowsToSave.some((row) => row.key.trim() === "")) {
      setSaveError("Every variable needs a key.");
      return;
    }

    setSaving(true);
    try {
      const result = await api.saveEnv(
        app.id,
        environment,
        rowsToSave.map((row) => ({ key: row.key.trim(), value: row.value })),
      );
      setEnv({ ...env, [environment]: result.vars });
      setDrafts((current) => ({
        ...current,
        [environment]: toDrafts(result.vars),
      }));
      setSavedNote(
        result.applied
          ? `Saved and restarted ${environmentTitle(environment)}.`
          : "Saved. It will be used on the next deploy.",
      );
    } catch (caught) {
      setSaveError(errorMessage(caught));
      if (caught instanceof ApiError && caught.code === "ENV_APPLY_FAILED") {
        await reload();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="sheet-section" aria-labelledby="env-title">
      <div className="section-head">
        <div>
          <h2 id="env-title" className="section-title">
            Env vars
          </h2>
          <p className="section-note">
            Stored encrypted at rest and injected into the app when it runs.{" "}
            <span className="mono">{RESERVED_KEYS}</span> are set by Bunstation
            and can't be changed here.
          </p>
        </div>
      </div>

      {loadError ? (
        <ErrorBanner message={loadError} onRetry={() => void reload()} />
      ) : null}

      {env === null ? (
        loadError === null ? (
          <p className="loading-note">Reading env vars...</p>
        ) : null
      ) : (
        <form
          className="card p-18 px-20 pb-20"
          onSubmit={(event) => void handleSave(event)}
        >
          <div className="env-tabs" role="tablist" aria-label="Environment">
            {ENVIRONMENTS.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                className="env-tab"
                data-active={environment === name}
                aria-selected={environment === name}
                onClick={() => selectEnvironment(name)}
                disabled={saving}
              >
                {environmentTitle(name)}
                <span className="env-tab__count">{drafts[name].length}</span>
              </button>
            ))}
          </div>

          {rows.length === 0 ? (
            <p className="empty-note">
              No env vars for {environmentTitle(environment)} yet.
            </p>
          ) : (
            <div className="flex flex-col gap-8">
              {rows.map((row) => (
                <div className="env-row" key={row.id}>
                  <input
                    className="field__input mono"
                    value={row.key}
                    onChange={(event) =>
                      updateRow(row.id, { key: event.target.value })
                    }
                    placeholder="KEY"
                    aria-label="Env var name"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <input
                    className="field__input mono"
                    value={row.value}
                    onChange={(event) =>
                      updateRow(row.id, { value: event.target.value })
                    }
                    placeholder="value"
                    aria-label="Env var value"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btn btn--quiet btn--small"
                    onClick={() => removeRow(row.id)}
                    disabled={saving}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          {saveError ? (
            <p className="form-error mt-12" role="alert">
              {saveError}
            </p>
          ) : null}
          {savedNote ? (
            <p className="env-saved" role="status">
              {savedNote}
            </p>
          ) : null}

          <div className="actions mt-16">
            <button
              type="button"
              className="btn btn--quiet btn--small"
              onClick={addRow}
              disabled={saving}
            >
              Add variable
            </button>
            <button
              type="submit"
              className="btn btn--primary"
              disabled={saving}
            >
              {saving
                ? "Saving..."
                : `Save ${environmentTitle(environment)} env`}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
