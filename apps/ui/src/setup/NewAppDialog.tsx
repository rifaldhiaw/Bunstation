import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  DeployMode,
  EnvironmentName,
  EnvTemplate,
  EnvVar,
} from "@bunstation/shared";
import { parseGitHubRepoUrl } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { ChoiceCards } from "../components/Choice.tsx";
import {
  AppFormFields,
  DeployModeField,
  focusAppField,
} from "../components/AppFormFields.tsx";
import {
  APP_FORM_DEFAULTS,
  DEPLOY_MODE_CHOICES,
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
import { environmentTitle, errorMessage } from "../lib/format.ts";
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
  pushReady?: boolean;
  onClose: () => void;
  onCreated: (app: AppWithEnvironments) => void;
}

export function NewAppDialog({
  open,
  takenNames,
  zoneName = null,
  pushReady = false,
  onClose,
  onCreated,
}: NewAppDialogProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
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
  const [created, setCreated] = useState<AppWithEnvironments | null>(null);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [tokenNote, setTokenNote] = useState<string | null>(null);
  const scanToken = useRef(0);
  const wasOpen = useRef(false);

  useEffect(() => {
    scanToken.current += 1;
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (wasOpen.current) return;
    wasOpen.current = true;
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
    setCreated(null);
    setRevealedToken(null);
    setTokenNote(null);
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
    setCreated(null);
    setRevealedToken(null);
    setTokenNote(null);
  }

  function finish(): void {
    if (created !== null) {
      onCreated(created);
      return;
    }
    onClose();
  }

  async function revealToken(app: AppWithEnvironments): Promise<void> {
    setRevealedToken(null);
    setTokenNote(null);
    try {
      const createdToken = await api.createToken(app.id, { label: "CI" });
      setRevealedToken(createdToken.token);
    } catch (caught) {
      setTokenNote(
        `The app was created, but its deploy token could not be created: ${errorMessage(caught)}. Create one in App settings → Deploy tokens.`,
      );
    }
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
        setScanNote(
          result.reason === "Not found"
            ? "Could not read the repo for .env.example (not found or private). You can add env vars later in App settings."
            : result.reason,
        );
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
    if (busy || step === 3) return;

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
      if (input.deployMode !== "ci") {
        onCreated(app);
        return;
      }
      setCreated(app);
      setStep(3);
      await revealToken(app);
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

  const appLabel =
    created?.name ?? (trimmedName === "" ? "your app" : trimmedName);
  const suggested = template === null ? [] : suggestedTemplateKeys(template);
  const optional = template === null ? [] : optionalTemplateKeys(template);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) finish();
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
            {step === 1
              ? "Add an app"
              : step === 2
                ? "How does it run?"
                : "Deploy token"}
          </h2>
          <p className="dialog-note">
            {step === 1
              ? "Paste the GitHub repo deploys build from, name the app, and pick what starts staging deploys."
              : step === 2
                ? `Pick how ${appLabel} builds and runs. You can change these and the deploy trigger later in App settings.`
                : `${appLabel} is created. This token lets your CI start staging deploys and is shown only once.`}
          </p>
        </header>

        <div className="dialog-body">
          {step === 1 ? (
            <>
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
              <DeployModeField
                idPrefix={ID_PREFIX}
                value={draft.deployMode}
                onChange={update}
                disabled={busy}
                hint={deployHint(draft.deployMode, pushReady)}
              />
            </>
          ) : step === 2 ? (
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
                          : " Saved encrypted and injected at runtime; leave a value empty to skip it for now."}
                      </p>
                      {optional.length > 0 ? (
                        <p className="section-note">
                          Optional:{" "}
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
          ) : (
            <div className="flex flex-col gap-14">
              {revealedToken !== null && created !== null ? (
                <div className="token-reveal">
                  <div className="flex flex-wrap items-start justify-between gap-14">
                    <div>
                      <h3 className="card-title">
                        Deploy token for {created.name}
                      </h3>
                      <p className="mt-4 text-125 text-ink-2">
                        Shown once. Copy it now; the agent only keeps its hash.
                      </p>
                    </div>
                    <CopyButton
                      value={revealedToken}
                      label="Copy token"
                      autoFocus
                    />
                  </div>
                  <code className="token-reveal__value">{revealedToken}</code>
                </div>
              ) : null}
              {tokenNote !== null ? (
                <p className="form-error" role="alert">
                  {tokenNote}
                </p>
              ) : null}
              {revealedToken !== null && created !== null ? (
                <div className="flex flex-col gap-8">
                  <div className="flex flex-wrap items-center justify-between gap-10">
                    <p className="section-note">
                      Queue a staging deploy from CI:
                    </p>
                    <CopyButton
                      value={ciCommand(created, revealedToken, zoneName)}
                      label="Copy curl"
                    />
                  </div>
                  <pre className="token-reveal__value token-reveal__value--wrap">
                    {ciCommand(created, revealedToken, zoneName)}
                  </pre>
                </div>
              ) : null}
              <p className="field__hint">
                You can change the build and deploy settings in App settings.
              </p>
            </div>
          )}

          {step !== 3 && formError !== null ? (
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
          {step === 3 ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={finish}
              disabled={busy}
            >
              {busy ? "Creating token..." : "Done"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn--quiet"
                onClick={finish}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--primary"
                disabled={busy}
              >
                {busy ? "Creating app..." : step === 1 ? "Next" : "Create app"}
              </button>
            </>
          )}
        </footer>
      </form>
    </Dialog>
  );
}

function deployHint(mode: DeployMode, pushReady: boolean): string | undefined {
  if (mode === "ci") {
    return "No webhook. Your CI calls the deploy API with a deploy token; we'll create one and show it once after the app is created.";
  }
  if (pushReady) return undefined;
  return `${DEPLOY_MODE_CHOICES.push.note} Until then, deploy from the app page or from CI with a token.`;
}

function ciCommand(
  app: AppWithEnvironments,
  token: string,
  zoneName: string | null,
): string {
  const url =
    zoneName === null
      ? "https://hooks.<zone>/api/v1/deploy"
      : `https://hooks.${zoneName}/api/v1/deploy`;
  const body = JSON.stringify({
    app: app.name,
    ref: `refs/heads/${app.stagingBranch}`,
    sha: "<commit-sha>",
  });
  return [
    `curl -X POST ${url} \\`,
    `  -H "Authorization: Bearer ${token}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${body}'`,
  ].join("\n");
}
