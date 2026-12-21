import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  EnvironmentName,
  EnvTemplate,
  EnvVar,
} from "@bunstation/shared";
import { parseGitHubRepoUrl } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { Dialog } from "../components/Dialog.tsx";
import { ChoiceCards } from "../components/Choice.tsx";
import { AppFormFields, focusAppField } from "../components/AppFormFields.tsx";
import {
  APP_FORM_DEFAULTS,
  SHAPE_CHOICES,
  appFormError,
  buildCreateInput,
  isAdvancedDefault,
  suggestAppName,
  validateAppForm,
  type AppField,
  type AppFormDraft,
  type AppShape,
} from "../lib/app-form.ts";
import { environmentTitle } from "../lib/format.ts";
import {
  appPublicUrl,
  generateSecret,
  isSecretKey,
  newEnvRow,
  optionalTemplateKeys,
  suggestedTemplateKeys,
  templateDefaultValue,
  type EnvDraftRow,
} from "../lib/env-template.ts";

const ID_PREFIX = "new-app";
const ENVIRONMENTS: readonly EnvironmentName[] = ["staging", "production"];

interface NewAppDialogProps {
  open: boolean;
  takenNames: ReadonlySet<string>;
  zoneName?: string | null;
  onClose: () => void;
  onCreated: (app: AppWithEnvironments) => void;
}

export function NewAppDialog({
  open,
  takenNames,
  zoneName = null,
  onClose,
  onCreated,
}: NewAppDialogProps) {
  const [step, setStep] = useState<1 | 2>(1);
  const [draft, setDraft] = useState<AppFormDraft>(APP_FORM_DEFAULTS);
  const [shape, setShape] = useState<AppShape>("detect");
  const [nameEdited, setNameEdited] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<AppField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [envTab, setEnvTab] = useState<EnvironmentName>("staging");
  const [envDrafts, setEnvDrafts] = useState<
    Record<EnvironmentName, EnvDraftRow[]>
  >({ staging: [], production: [] });
  const [template, setTemplate] = useState<EnvTemplate | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const scanToken = useRef(0);

  useEffect(() => {
    scanToken.current += 1;
    if (!open) return;
    setStep(1);
    setDraft(APP_FORM_DEFAULTS);
    setShape("detect");
    setNameEdited(false);
    setAdvancedOpen(false);
    setErrors({});
    setFormError(null);
    setBusy(false);
    setEnvTab("staging");
    setEnvDrafts({ staging: [], production: [] });
    setTemplate(null);
    setScanning(false);
    setScanNote(null);
  }, [open]);

  function update<K extends keyof AppFormDraft>(
    field: K,
    value: AppFormDraft[K],
  ): void {
    setDraft((current) => {
      const next = { ...current, [field]: value };
      if (field === "repoUrl") {
        const repoUrl = typeof value === "string" ? value : current.repoUrl;
        if (!nameEdited) {
          const suggestion = suggestAppName(repoUrl);
          if (suggestion !== "" || current.name === "") {
            next.name = suggestion;
          }
        }
      }
      return next;
    });
    if (field === "name") {
      setNameEdited(typeof value === "string" && value.trim() !== "");
    }
    setErrors((current) => {
      if (current[field as AppField] === undefined) return current;
      const next = { ...current };
      delete next[field as AppField];
      return next;
    });
    setFormError(null);
  }

  function changeShape(next: AppShape): void {
    setShape(next);
    setErrors({});
    setFormError(null);
    setAdvancedOpen(!isAdvancedDefault(next, draft));
  }

  function handleBack(): void {
    if (busy) return;
    setStep(1);
    setErrors({});
    setFormError(null);
  }

  function templateUrl(environment: EnvironmentName): string | null {
    return appPublicUrl(draft.name.trim(), environment, zoneName);
  }

  function rowsForTemplate(
    found: EnvTemplate,
    environment: EnvironmentName,
  ): EnvDraftRow[] {
    const url = templateUrl(environment);
    return suggestedTemplateKeys(found).map((item) =>
      newEnvRow(item.key, templateDefaultValue(item, url)),
    );
  }

  async function scanTemplate(): Promise<void> {
    const repo = parseGitHubRepoUrl(draft.repoUrl.trim());
    if (repo === null) return;
    const token = ++scanToken.current;
    setScanning(true);
    setTemplate(null);
    setScanNote(null);
    setEnvDrafts({ staging: [], production: [] });
    try {
      const rootDirectory =
        draft.rootDirectory.trim() === "" ? null : draft.rootDirectory.trim();
      const result = await api.scanEnvTemplate(repo.url, rootDirectory);
      if (scanToken.current !== token) return;
      if (result.template !== null) {
        setTemplate(result.template);
        setEnvDrafts({
          staging: rowsForTemplate(result.template, "staging"),
          production: rowsForTemplate(result.template, "production"),
        });
      } else if (result.reason !== null && !result.reason.startsWith("No ")) {
        setScanNote(result.reason);
      }
    } catch {
      if (scanToken.current !== token) return;
      setTemplate(null);
      setScanNote(
        "Could not inspect the repo for .env.example; you can add env vars later in App settings.",
      );
    } finally {
      if (scanToken.current === token) setScanning(false);
    }
  }

  function updateEnvRow(
    id: number,
    patch: Partial<Pick<EnvDraftRow, "key" | "value">>,
  ): void {
    setEnvDrafts((current) => ({
      ...current,
      [envTab]: current[envTab].map((row) =>
        row.id === id ? { ...row, ...patch } : row,
      ),
    }));
  }

  function removeEnvRow(id: number): void {
    setEnvDrafts((current) => ({
      ...current,
      [envTab]: current[envTab].filter((row) => row.id !== id),
    }));
  }

  function addOptionalEnv(): void {
    if (template === null) return;
    const optional = optionalTemplateKeys(template);
    const url = templateUrl(envTab);
    setEnvDrafts((current) => {
      const rows = [...current[envTab]];
      const present = new Set(
        rows.map((row) => row.key.trim()).filter((key) => key !== ""),
      );
      for (const item of optional) {
        if (present.has(item.key)) continue;
        rows.push(newEnvRow(item.key, templateDefaultValue(item, url)));
        present.add(item.key);
      }
      return { ...current, [envTab]: rows };
    });
  }

  function copyStagingEnv(): void {
    setEnvDrafts((current) => ({
      ...current,
      [envTab]: current.staging.map((row) => newEnvRow(row.key, row.value)),
    }));
  }

  function envVars(rows: EnvDraftRow[]): EnvVar[] {
    return rows
      .filter((row) => row.key.trim() !== "" && row.value !== "")
      .map((row) => ({ key: row.key.trim(), value: row.value }));
  }

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;

    const stepErrors = validateAppForm(draft, shape, {
      mode: "create",
      takenNames,
    });
    if (Object.keys(stepErrors).length > 0) {
      setErrors(stepErrors);
      setFormError(null);
      focusAppField(ID_PREFIX, stepErrors);
      return;
    }
    if (step === 1) {
      setErrors({});
      setStep(2);
      setAdvancedOpen(!isAdvancedDefault(shape, draft));
      void scanTemplate();
      return;
    }

    setErrors({});
    setFormError(null);
    setBusy(true);
    try {
      const input = buildCreateInput(draft, shape);
      const staging = envVars(envDrafts.staging);
      const production = envVars(envDrafts.production);
      if (staging.length > 0 || production.length > 0) {
        input.env = { staging, production };
      }
      const { app } = await api.createApp(input);
      onCreated(app);
    } catch (caught) {
      const { field, message } = appFormError(caught);
      if (field === null) {
        setFormError(message);
      } else {
        setErrors({ [field]: message });
        focusAppField(ID_PREFIX, { [field]: message });
      }
    } finally {
      setBusy(false);
    }
  }

  const trimmedName = draft.name.trim();
  const shownErrors: Partial<Record<AppField, string>> = { ...errors };
  if (
    shownErrors.name === undefined &&
    trimmedName !== "" &&
    takenNames.has(trimmedName)
  ) {
    shownErrors.name = `An app named '${trimmedName}' already exists.`;
  }

  const appLabel = trimmedName === "" ? "your app" : trimmedName;
  const suggested = template === null ? [] : suggestedTemplateKeys(template);
  const optional = template === null ? [] : optionalTemplateKeys(template);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      labelledBy="new-app-title"
      wide
    >
      <form
        className="dialog-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <header className="dialog-head">
          <h2 id="new-app-title" className="dialog-title">
            {step === 1 ? "Add an app" : "How does it run?"}
          </h2>
          <p className="dialog-note">
            {step === 1
              ? "Name the app and paste its GitHub repo. The next step picks how it builds and runs."
              : `Pick how ${appLabel} builds and runs. You can change this later in App settings.`}
          </p>
        </header>

        <div className="dialog-body">
          {step === 1 ? (
            <AppFormFields
              idPrefix={ID_PREFIX}
              draft={draft}
              shape={shape}
              errors={shownErrors}
              advancedOpen={advancedOpen}
              onAdvancedOpenChange={setAdvancedOpen}
              onChange={update}
              showShape={false}
              disabled={busy}
            />
          ) : (
            <>
              <ChoiceCards
                legend="App type"
                name={`${ID_PREFIX}-shape`}
                value={shape}
                options={SHAPE_CHOICES}
                onChange={changeShape}
                disabled={busy}
              />
              <AppFormFields
                idPrefix={ID_PREFIX}
                draft={draft}
                shape={shape}
                errors={shownErrors}
                advancedOpen={advancedOpen}
                onAdvancedOpenChange={setAdvancedOpen}
                onChange={update}
                showIdentity={false}
                disabled={busy}
              />
              {scanning ? (
                <p className="loading-note">
                  Checking the repo for .env.example...
                </p>
              ) : scanNote !== null && template === null ? (
                <p className="field__hint">{scanNote}</p>
              ) : null}
              {template !== null && template.keys.length > 0 ? (
                <section
                  className="card p-18 px-20 pb-20"
                  aria-labelledby="new-app-env-title"
                >
                  <div className="section-head">
                    <div>
                      <h3 id="new-app-env-title" className="card-title">
                        Environment variables
                      </h3>
                      <p className="section-note">
                        Found <span className="mono">{template.file}</span>.
                        {suggested.length === 0
                          ? " It only lists optional vars; add them below if you need them."
                          : " These are saved encrypted with the app and injected at runtime; you can edit them later in App settings. Leave a value empty to skip it for now."}
                      </p>
                      {optional.length > 0 ? (
                        <p className="section-note">
                          Optional in {template.file}:{" "}
                          <span className="mono">
                            {optional.map((item) => item.key).join(", ")}
                          </span>
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-10">
                    <div
                      className="env-tabs"
                      role="tablist"
                      aria-label="Environment"
                    >
                      {ENVIRONMENTS.map((name) => (
                        <button
                          key={name}
                          type="button"
                          role="tab"
                          className="env-tab"
                          data-active={envTab === name}
                          aria-selected={envTab === name}
                          onClick={() => setEnvTab(name)}
                          disabled={busy}
                        >
                          {environmentTitle(name)}
                          <span className="env-tab__count">
                            {envDrafts[name].length}
                          </span>
                        </button>
                      ))}
                    </div>
                    {envTab === "production" &&
                    envDrafts.staging.some(
                      (row) => row.key.trim() !== "" || row.value !== "",
                    ) ? (
                      <button
                        type="button"
                        className="btn btn--quiet btn--small mb-16"
                        onClick={copyStagingEnv}
                        disabled={busy}
                      >
                        Copy from staging
                      </button>
                    ) : null}
                  </div>
                  {envDrafts[envTab].length === 0 ? (
                    <p className="empty-note">
                      No template vars for {environmentTitle(envTab)}.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-8">
                      {envDrafts[envTab].map((row) => {
                        const secret = isSecretKey(row.key);
                        return (
                          <div className="env-row" key={row.id}>
                            <input
                              className="field__input mono"
                              value={row.key}
                              readOnly
                              aria-label="Env var name"
                            />
                            <input
                              className="field__input mono"
                              value={row.value}
                              onChange={(event) =>
                                updateEnvRow(row.id, {
                                  value: event.target.value,
                                })
                              }
                              placeholder={secret ? "secret value" : "value"}
                              aria-label={`${row.key} value`}
                              autoComplete="off"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              disabled={busy}
                            />
                            <div className="flex flex-wrap items-center gap-6">
                              {secret ? (
                                <button
                                  type="button"
                                  className="btn btn--quiet btn--small"
                                  onClick={() =>
                                    updateEnvRow(row.id, {
                                      value: generateSecret(),
                                    })
                                  }
                                  disabled={busy}
                                  aria-label={`Generate ${row.key} value`}
                                >
                                  Generate
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn btn--quiet btn--small"
                                onClick={() => removeEnvRow(row.id)}
                                disabled={busy}
                              >
                                Skip
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {optional.length > 0 ? (
                    <div className="actions mt-12">
                      <button
                        type="button"
                        className="btn btn--quiet btn--small"
                        onClick={addOptionalEnv}
                        disabled={busy}
                      >
                        Add optional keys
                      </button>
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          )}

          {formError !== null ? (
            <p className="form-error" role="alert">
              {formError}
            </p>
          ) : null}
        </div>

        <footer className="dialog-actions">
          {step === 2 ? (
            <button
              type="button"
              className="btn btn--quiet"
              onClick={handleBack}
              disabled={busy}
            >
              Back
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--quiet"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? "Creating app..." : step === 1 ? "Next" : "Create app"}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
