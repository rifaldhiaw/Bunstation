import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppEnv,
  AppWithEnvironments,
  EnvironmentName,
  EnvTemplate,
} from "@bunstation/shared";
import { api, ApiError } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { environmentTitle, errorMessage, shortSha } from "../lib/format.ts";
import {
  appPublicUrl,
  draftsFromVars,
  generateSecret,
  isSecretKey,
  missingTemplateKeys,
  newEnvRow,
  optionalTemplateKeys,
  placeholderWarning,
  suggestedTemplateKeys,
  templateDefaultValue,
  templateRows,
  varsFromDrafts,
  type EnvDraftRow,
} from "../lib/env-template.ts";

interface EnvSectionProps {
  app: AppWithEnvironments;
  zoneName?: string | null;
}

const ENVIRONMENTS: readonly EnvironmentName[] = ["staging", "production"];
const RESERVED_KEYS =
  "PORT, HOST, DATA_DIR, APP_NAME, APP_ENV, GIT_SHA, RELEASE_ID, NODE_ENV, HOME and PATH";

export function EnvSection({ app, zoneName = null }: EnvSectionProps) {
  const [environment, setEnvironment] = useState<EnvironmentName>("staging");
  const [env, setEnv] = useState<AppEnv | null>(null);
  const [template, setTemplate] = useState<EnvTemplate | null>(null);
  const [drafts, setDrafts] = useState<Record<EnvironmentName, EnvDraftRow[]>>({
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
        staging: draftsFromVars(data.env.staging),
        production: draftsFromVars(data.env.production),
      });
      setLoadError(null);
      return data.env;
    } catch (caught) {
      setLoadError(errorMessage(caught));
      return null;
    }
  }, [app.id]);

  const loadTemplate = useCallback(async (): Promise<void> => {
    try {
      const data = await api.envTemplate(app.id);
      setTemplate(data.template);
    } catch {
      setTemplate(null);
    }
  }, [app.id]);

  useEffect(() => {
    setEnvironment("staging");
    setEnv(null);
    setTemplate(null);
    setDrafts({ staging: [], production: [] });
    setLoadError(null);
    setSaveError(null);
    setSavedNote(null);
    setSaving(false);
    void reload();
    void loadTemplate();
  }, [reload, loadTemplate]);

  const rows = drafts[environment];

  function setRows(updater: (current: EnvDraftRow[]) => EnvDraftRow[]): void {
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
    setRows((current) => [...current, newEnvRow()]);
  }

  function removeRow(id: number): void {
    setRows((current) => current.filter((row) => row.id !== id));
  }

  function updateRow(
    id: number,
    patch: Partial<Pick<EnvDraftRow, "key" | "value">>,
  ): void {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  function environmentUrl(target: EnvironmentName): string | null {
    const record = app.environments.find((item) => item.name === target);
    return appPublicUrl(app.name, target, zoneName, record?.subdomain ?? null);
  }

  function addMissing(): void {
    if (template === null) return;
    const url = environmentUrl(environment);
    setRows((current) => templateRows(template, url, current));
  }

  function addOptional(): void {
    if (template === null) return;
    const optional = optionalTemplateKeys(template);
    const url = environmentUrl(environment);
    setRows((current) => {
      const next = [...current];
      const present = new Set(
        next.map((row) => row.key.trim()).filter((key) => key !== ""),
      );
      for (const item of optional) {
        if (present.has(item.key)) continue;
        next.push(newEnvRow(item.key, templateDefaultValue(item, url)));
        present.add(item.key);
      }
      return next;
    });
  }

  function generate(rowId: number): void {
    updateRow(rowId, { value: generateSecret() });
  }

  function copyFromStaging(): void {
    setDrafts((current) => ({
      ...current,
      [environment]: current.staging.map((row) =>
        newEnvRow(row.key, row.value),
      ),
    }));
    setSavedNote(null);
    setSaveError(null);
  }

  const suggested = template === null ? [] : suggestedTemplateKeys(template);
  const optional = template === null ? [] : optionalTemplateKeys(template);
  const missingByEnv: Record<EnvironmentName, number> = {
    staging:
      template === null
        ? 0
        : missingTemplateKeys(template, varsFromDrafts(drafts.staging)).length,
    production:
      template === null
        ? 0
        : missingTemplateKeys(template, varsFromDrafts(drafts.production))
            .length,
  };
  const missingCurrent =
    template === null
      ? []
      : missingTemplateKeys(template, varsFromDrafts(rows));
  const warnings = rows.flatMap((row) => {
    const key = row.key.trim();
    if (key === "") return [];
    const warning = placeholderWarning(key, row.value);
    return warning === null ? [] : [{ id: row.id, key, warning }];
  });
  const stagingHasRows = drafts.staging.some(
    (row) => row.key.trim() !== "" || row.value !== "",
  );

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving || env === null) return;
    setSaveError(null);
    setSavedNote(null);

    const rowsToSave = rows.filter(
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
        [environment]: draftsFromVars(result.vars),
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
            Stored encrypted at rest and injected into the app when it runs.
            Write persistent data to <span className="mono">DATA_DIR</span>;{" "}
            <span className="mono">{RESERVED_KEYS}</span> are set by Bunstation
            and can't be changed here.
          </p>
        </div>
        {template !== null && suggested.length > 0 ? (
          <span className="status-inline">
            <span
              className="lamp"
              data-tone={
                missingByEnv.staging + missingByEnv.production > 0
                  ? "building"
                  : "live"
              }
              aria-hidden="true"
            />
            <span
              className="status-text"
              data-tone={
                missingByEnv.staging + missingByEnv.production > 0
                  ? "building"
                  : "live"
              }
            >
              {missingByEnv.staging + missingByEnv.production > 0
                ? `${missingByEnv.staging + missingByEnv.production} missing from template`
                : "Template filled"}
            </span>
          </span>
        ) : null}
      </div>

      {loadError ? (
        <ErrorBanner message={loadError} onRetry={() => void reload()} />
      ) : null}

      {env === null ? (
        loadError === null ? (
          <p className="loading-note">Reading env vars...</p>
        ) : null
      ) : (
        <>
          {template !== null ? (
            <div className="notice mb-14">
              <div className="flex flex-wrap items-start justify-between gap-x-14 gap-y-10">
                <div className="min-w-0">
                  <p className="text-125 font-medium text-ink">
                    From <span className="mono">{template.file}</span>
                    {template.gitSha !== null ? (
                      <span className="text-ink-3">
                        {" "}
                        · commit{" "}
                        <span className="mono">
                          {shortSha(template.gitSha)}
                        </span>
                      </span>
                    ) : null}
                  </p>
                  <p className="mt-4 text-12 text-ink-2">
                    {suggested.length === 0
                      ? "This file has no env vars to fill."
                      : `${suggested.length} suggested var${suggested.length === 1 ? "" : "s"} · Staging ${missingByEnv.staging} missing · Production ${missingByEnv.production} missing.`}
                  </p>
                  {optional.length > 0 ? (
                    <p className="mt-4 text-12 text-ink-3">
                      Optional in {template.file}:{" "}
                      <span className="mono">
                        {optional.map((item) => item.key).join(", ")}
                      </span>
                    </p>
                  ) : null}
                </div>
                <div className="actions">
                  {missingCurrent.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={addMissing}
                      disabled={saving}
                    >
                      Add missing to {environmentTitle(environment)}
                    </button>
                  ) : null}
                  {optional.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={addOptional}
                      disabled={saving}
                    >
                      Add optional keys
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          <form
            className="card p-18 px-20 pb-20"
            onSubmit={(event) => void handleSave(event)}
          >
            <div className="flex flex-wrap items-center justify-between gap-10">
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
                    <span className="env-tab__count">
                      {drafts[name].length}
                    </span>
                  </button>
                ))}
              </div>
              {environment === "production" && stagingHasRows ? (
                <button
                  type="button"
                  className="btn btn--quiet btn--small mb-16"
                  onClick={copyFromStaging}
                  disabled={saving}
                >
                  Copy from staging
                </button>
              ) : null}
            </div>

            {rows.length === 0 ? (
              <p className="empty-note">
                No env vars for {environmentTitle(environment)} yet.
              </p>
            ) : (
              <div className="flex flex-col gap-8">
                {rows.map((row) => {
                  const secret = isSecretKey(row.key.trim());
                  return (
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
                        placeholder={secret ? "secret value" : "value"}
                        aria-label="Env var value"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                      <div className="flex flex-wrap items-center gap-6">
                        {secret ? (
                          <button
                            type="button"
                            className="btn btn--quiet btn--small"
                            onClick={() => generate(row.id)}
                            disabled={saving}
                            aria-label={`Generate ${row.key.trim() || "secret"} value`}
                          >
                            Generate
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn--quiet btn--small"
                          onClick={() => removeRow(row.id)}
                          disabled={saving}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {warnings.length > 0 ? (
              <div className="notice notice--warn mt-12" role="status">
                <p className="text-12 font-medium">Check these values</p>
                <ul className="mt-4 flex flex-col gap-2">
                  {warnings.map((item) => (
                    <li key={item.id} className="text-12">
                      <span className="mono">{item.key}</span>: {item.warning}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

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
        </>
      )}
    </section>
  );
}
