import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  DeployMode,
  EnvironmentName,
  EnvTemplate,
  EnvVar,
  RepoInspectResult,
} from "@bunstation/shared";
import { parseGitHubRepoUrl } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { ChoiceCards } from "../components/Choice.tsx";
import {
  AppFormFields,
  DeployModeField,
  FieldInput,
  focusAppField,
} from "../components/AppFormFields.tsx";
import { ChoiceGlyph } from "../components/icons.tsx";
import {
  APP_FORM_DEFAULTS,
  DEPLOY_MODE_CHOICES,
  SHAPE_CHOICES,
  appFormError,
  buildCreateInput,
  isAdvancedDefault,
  planSummary,
  shapeDraft,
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
type QuestionKind = "react-router" | "vite" | "unknown";

interface InspectionState {
  status: "idle" | "loading" | "ready" | "error";
  result: RepoInspectResult | null;
  error: string | null;
  key: string | null;
}

const RR_OPTIONS = [
  {
    value: "spa",
    title: "Static SPA",
    note: "No runtime server; Bunstation serves build/client with an index.html fallback.",
    glyph: "static" as const,
  },
  {
    value: "server",
    title: "Server-rendered",
    note: "Runs the package start script after the build (React Router fullstack).",
    glyph: "bun" as const,
  },
  {
    value: "auto",
    title: "Not sure — decide from build output",
    note: "If build/server/index.js exists it runs the server; otherwise it serves build/client.",
    glyph: "detect" as const,
  },
] as const;

const VITE_OPTIONS = [
  {
    value: "static",
    title: "Static files",
    note: "Serves the build output folder (Vite default: dist).",
    glyph: "static" as const,
  },
  {
    value: "server",
    title: "It runs a server",
    note: "Runs a Bun entry from your app; add the entry under Advanced if it is not auto-detected.",
    glyph: "bun" as const,
  },
  {
    value: "auto",
    title: "Not sure — decide from build output",
    note: "Nitro .output or a Bun entry runs as a server; a static dist/ folder is served.",
    glyph: "detect" as const,
  },
] as const;

const UNKNOWN_OPTIONS = [
  {
    value: "static",
    title: "Static files",
    note: "A build output folder served by Bunstation with no process.",
    glyph: "static" as const,
  },
  {
    value: "bun",
    title: "Server process",
    note: "Runs a Bun entry after the build; entry can be auto-detected.",
    glyph: "bun" as const,
  },
  {
    value: "start",
    title: "Fullstack start script",
    note: "Runs package.json scripts.start with bun --bun run start.",
    glyph: "bun" as const,
  },
  {
    value: "detect",
    title: "Decide from build output",
    note: "Detect Nitro, a server build, a static folder or a Bun entry after the build.",
    glyph: "detect" as const,
  },
] as const;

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
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [draft, setDraft] = useState<AppFormDraft>(APP_FORM_DEFAULTS);
  const [shape, setShape] = useState<AppShape>("detect");
  const [shapeEdited, setShapeEdited] = useState(false);
  const [questionChoice, setQuestionChoice] = useState<string | null>(null);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [rootOpen, setRootOpen] = useState(false);
  const [nameEdited, setNameEdited] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [inspection, setInspection] = useState<InspectionState>({
    status: "idle",
    result: null,
    error: null,
    key: null,
  });
  const [errors, setErrors] = useState<Partial<Record<AppField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [envTab, setEnvTab] = useState<EnvironmentName>("staging");
  const [envDrafts, setEnvDrafts] = useState<
    Record<EnvironmentName, EnvDraftRow[]>
  >({ staging: [], production: [] });
  const [template, setTemplate] = useState<EnvTemplate | null>(null);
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
    setDraft({
      ...APP_FORM_DEFAULTS,
      deployMode: pushReady ? "push" : "ci",
    });
    setShape("detect");
    setShapeEdited(false);
    setQuestionChoice(null);
    setOverrideOpen(false);
    setRootOpen(false);
    setNameEdited(false);
    setAdvancedOpen(false);
    setInspection({ status: "idle", result: null, error: null, key: null });
    setErrors({});
    setFormError(null);
    setBusy(false);
    setEnvTab("staging");
    setEnvDrafts({ staging: [], production: [] });
    setTemplate(null);
    setScanNote(null);
    setCreated(null);
    setRevealedToken(null);
    setTokenNote(null);
    // pushReady is read only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const repo = parseGitHubRepoUrl(draft.repoUrl.trim());
    if (repo === null) {
      setInspection({ status: "idle", result: null, error: null, key: null });
      return;
    }
    const rootDirectory =
      draft.rootDirectory.trim() === "" ? null : draft.rootDirectory.trim();
    const key = `${repo.url}#${rootDirectory ?? ""}`;
    const token = ++scanToken.current;
    setInspection({ status: "loading", result: null, error: null, key });
    setFormError(null);
    const timer = setTimeout(() => {
      void api
        .inspectRepo(repo.url, rootDirectory)
        .then((result) => {
          if (scanToken.current !== token) return;
          setInspection({
            status: "ready",
            result,
            error: null,
            key,
          });
          applyInspectionResult(result);
        })
        .catch((caught: unknown) => {
          if (scanToken.current !== token) return;
          setInspection({
            status: "error",
            result: null,
            error: errorMessage(caught),
            key,
          });
          setTemplate(null);
          setScanNote(null);
          setEnvDrafts({ staging: [], production: [] });
        });
    }, 500);
    return () => clearTimeout(timer);
    // Re-inspect only when the repo or its root directory changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draft.repoUrl, draft.rootDirectory]);

  function applyInspectionResult(result: RepoInspectResult): void {
    setTemplate(result.template);
    setScanNote(
      result.templateReason !== null && !result.templateReason.startsWith("No ")
        ? result.templateReason
        : null,
    );
    if (result.template !== null) {
      const found = result.template;
      setEnvDrafts({
        staging: rowsForTemplate(found, "staging"),
        production: rowsForTemplate(found, "production"),
      });
    } else {
      setEnvDrafts({ staging: [], production: [] });
    }
    if (shapeEdited) return;
    const signals = result.signals;
    if (signals === null) {
      setShape("detect");
      setQuestionChoice(null);
      return;
    }
    if (signals.nitro) {
      setShape("nitro");
      setQuestionChoice(null);
      return;
    }
    if (signals.reactRouter || signals.vite) {
      setShape("detect");
      setQuestionChoice(null);
      return;
    }
    if (signals.entry !== null) {
      setShape("bun");
      setQuestionChoice(null);
      setDraft((current) =>
        current.entry.trim() === ""
          ? { ...current, entry: signals.entry ?? "" }
          : current,
      );
      return;
    }
    setShape("detect");
    setQuestionChoice(null);
  }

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
        next.entry = "";
        next.outputDirectory = "";
        next.artifactMode = "source";
      }
      if (field === "rootDirectory") {
        next.entry = "";
        next.outputDirectory = "";
        next.artifactMode = "source";
      }
      return next;
    });
    if (field === "name") {
      setNameEdited(typeof value === "string" && value.trim() !== "");
    }
    if (field === "repoUrl" || field === "rootDirectory") {
      setShapeEdited(false);
      setQuestionChoice(null);
      setOverrideOpen(false);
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
    const nextDraft = shapeDraft(draft, shape, next);
    setShape(next);
    setShapeEdited(true);
    setOverrideOpen(false);
    setDraft(nextDraft);
    setErrors({});
    setFormError(null);
    setAdvancedOpen(!isAdvancedDefault(next, nextDraft));
  }

  function answerQuestion(kind: QuestionKind, choice: string): void {
    setQuestionChoice(choice);
    setErrors({});
    setFormError(null);
    const nextShape: AppShape =
      kind === "react-router"
        ? choice === "spa"
          ? "static"
          : choice === "server"
            ? "start"
            : "detect"
        : kind === "vite"
          ? choice === "static"
            ? "static"
            : choice === "server"
              ? "bun"
              : "detect"
          : choice === "static"
            ? "static"
            : choice === "bun"
              ? "bun"
              : choice === "start"
                ? "start"
                : "detect";
    setShape(nextShape);
    setDraft((current) => {
      const next = shapeDraft(current, shape, nextShape);
      if (kind === "react-router" && choice === "spa") {
        return { ...next, outputDirectory: "build/client" };
      }
      if (kind === "vite" && choice === "static") {
        return {
          ...next,
          outputDirectory:
            next.outputDirectory.trim() === "" ? "dist" : next.outputDirectory,
        };
      }
      return next;
    });
  }

  function handleBack(): void {
    if (busy) return;
    if (step === 3) {
      setStep(2);
    } else if (step === 2) {
      setStep(1);
    }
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

  function questionKind(): QuestionKind | null {
    if (shapeEdited || inspection.status !== "ready") return null;
    const signals = inspection.result?.signals ?? null;
    if (signals === null) return "unknown";
    if (signals.nitro) return null;
    if (signals.reactRouter) return "react-router";
    if (signals.vite) return "vite";
    if (signals.entry !== null) return null;
    return "unknown";
  }

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy || step === 4) return;

    if (step === 1) {
      const all = validateAppForm(draft, "detect", {
        mode: "create",
        takenNames,
      });
      const stepErrors: Partial<Record<AppField, string>> = {};
      if (all.repoUrl !== undefined) stepErrors.repoUrl = all.repoUrl;
      if (all.name !== undefined) stepErrors.name = all.name;
      if (all.rootDirectory !== undefined) {
        stepErrors.rootDirectory = all.rootDirectory;
      }
      if (Object.keys(stepErrors).length > 0) {
        setErrors(stepErrors);
        setFormError(null);
        if (stepErrors.rootDirectory !== undefined) setRootOpen(true);
        focusAppField(ID_PREFIX, stepErrors);
        return;
      }
      setErrors({});
      setStep(2);
      setAdvancedOpen(!isAdvancedDefault(shape, draft));
      return;
    }

    if (step === 2) {
      const kind = questionKind();
      if (kind !== null && questionChoice === null) {
        setFormError("Choose how this app runs to continue.");
        return;
      }
      const signals = inspection.result?.signals ?? null;
      if (shape === "start" && signals !== null && !signals.startScript) {
        setFormError(
          "This app has no start script in package.json (scripts.start). Add one or choose another app type.",
        );
        return;
      }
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
      setErrors({});
      setFormError(null);
      setStep(3);
      return;
    }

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
      setStep(4);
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
  const kind = step === 2 ? questionKind() : null;
  const signals = inspection.result?.signals ?? null;
  const startScriptMissing =
    shape === "start" && signals !== null && !signals.startScript;
  const shapeChoice = SHAPE_CHOICES.find((choice) => choice.value === shape);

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
                : step === 3
                  ? "Deploy and environment"
                  : "Deploy token"}
          </h2>
          <p className="dialog-note">
            {step === 1
              ? "Paste the GitHub repo Bunstation builds from, name the app, and set a root folder if this is a monorepo."
              : step === 2
                ? `We'll check the repo and choose a safe way to run ${appLabel}. You can change it if you know better.`
                : step === 3
                  ? `Last details for ${appLabel}: how staging deploys start and any env vars from .env.example.`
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
              <details
                className="disclosure"
                open={rootOpen}
                onToggle={(event) => setRootOpen(event.currentTarget.open)}
              >
                <summary className="disclosure__summary">
                  <span className="disclosure__label">
                    Building from a subfolder?
                  </span>
                  <span className="disclosure__detail">
                    {draft.rootDirectory.trim() === ""
                      ? "repo root"
                      : draft.rootDirectory.trim()}
                  </span>
                </summary>
                <div className="disclosure__body">
                  <FieldInput
                    idPrefix={ID_PREFIX}
                    field="rootDirectory"
                    shape={shape}
                    value={draft.rootDirectory}
                    error={shownErrors.rootDirectory}
                    onChange={update}
                    disabled={busy}
                  />
                </div>
              </details>
              <RepoInspectionNote inspection={inspection} />
            </>
          ) : step === 2 ? (
            <>
              {inspection.status === "loading" ? (
                <p className="loading-note">Checking the repository...</p>
              ) : (
                <RepoInspectionNote inspection={inspection} />
              )}
              {inspection.status === "loading" ? null : kind !== null ? (
                <section aria-labelledby="new-app-question-title">
                  <h3 id="new-app-question-title" className="card-title">
                    {kind === "react-router"
                      ? "Does this React Router app render on a server at runtime?"
                      : kind === "vite"
                        ? "Does this Vite app only output static files, or does it run a server?"
                        : "How should Bunstation run this app?"}
                  </h3>
                  <ChoiceCards
                    legend="How it runs"
                    name={`${ID_PREFIX}-question`}
                    value={questionChoice ?? ""}
                    options={
                      kind === "react-router"
                        ? RR_OPTIONS
                        : kind === "vite"
                          ? VITE_OPTIONS
                          : UNKNOWN_OPTIONS
                    }
                    onChange={(choice) => answerQuestion(kind, choice)}
                    disabled={busy}
                  />
                </section>
              ) : (
                <section
                  className="card p-18 px-20 pb-20"
                  aria-labelledby="new-app-plan-title"
                >
                  <div className="flex flex-wrap items-start justify-between gap-10">
                    <div className="flex items-center gap-8">
                      <ChoiceGlyph
                        name={shapeChoice?.glyph ?? "detect"}
                        width={18}
                        height={18}
                      />
                      <div>
                        <h3 id="new-app-plan-title" className="card-title">
                          {shapeChoice?.title ?? "Plan"}
                        </h3>
                        <p className="section-note">
                          {planSummary(draft, shape)}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={() => setOverrideOpen((open) => !open)}
                      disabled={busy}
                    >
                      {overrideOpen ? "Keep this plan" : "Change app type"}
                    </button>
                  </div>
                </section>
              )}
              {kind === null && overrideOpen ? (
                <ChoiceCards
                  legend="App type"
                  name={`${ID_PREFIX}-shape`}
                  value={shape}
                  options={SHAPE_CHOICES}
                  onChange={changeShape}
                  disabled={busy}
                />
              ) : null}
              {kind === null || questionChoice !== null ? (
                <>
                  <AppFormFields
                    idPrefix={ID_PREFIX}
                    draft={draft}
                    shape={shape}
                    errors={shownErrors}
                    advancedOpen={advancedOpen}
                    onAdvancedOpenChange={setAdvancedOpen}
                    onChange={update}
                    showIdentity={false}
                    omitFields={["rootDirectory"]}
                    showSummary={false}
                    disabled={busy}
                  />
                  {startScriptMissing ? (
                    <p className="form-error" role="alert">
                      package.json has no scripts.start. Add a start script or
                      choose another app type.
                    </p>
                  ) : null}
                </>
              ) : null}
            </>
          ) : step === 3 ? (
            <>
              <DeployModeField
                idPrefix={ID_PREFIX}
                value={draft.deployMode}
                onChange={update}
                disabled={busy}
                hint={deployHint(draft.deployMode, pushReady)}
              />
              <p className="notice">{planSummary(draft, shape)}</p>
              {inspection.status === "loading" ? (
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

          {step !== 4 && formError !== null ? (
            <p className="form-error" role="alert">
              {formError}
            </p>
          ) : null}
        </div>

        <footer className="dialog-actions">
          {step === 2 || step === 3 ? (
            <button
              type="button"
              className="btn btn--quiet"
              onClick={handleBack}
              disabled={busy}
            >
              Back
            </button>
          ) : null}
          {step === 4 ? (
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
                disabled={
                  busy || (step === 2 && inspection.status === "loading")
                }
              >
                {busy ? "Creating app..." : step === 3 ? "Create app" : "Next"}
              </button>
            </>
          )}
        </footer>
      </form>
    </Dialog>
  );
}

function RepoInspectionNote({ inspection }: { inspection: InspectionState }) {
  if (inspection.status === "loading") {
    return <p className="loading-note">Reading repository files...</p>;
  }
  if (inspection.status === "error") {
    return (
      <p className="notice">
        Could not inspect this repo: {inspection.error ?? "unknown error"}. You
        can still create the app; Bunstation will decide from the build output.
      </p>
    );
  }
  if (inspection.status !== "ready" || inspection.result === null) return null;
  const result = inspection.result;
  if (result.reason !== null) {
    return (
      <p className="notice">
        Could not inspect this repo: {result.reason}. You can still create the
        app; Bunstation will decide from the build output.
      </p>
    );
  }
  const signals = result.signals;
  const summary =
    signals === null
      ? "Repository files could not be read; we'll decide from the build output."
      : signals.nitro
        ? "Nitro project detected — it will run as a Nitro server from Source."
        : signals.reactRouter
          ? "React Router framework detected — choose SPA or server-rendered next."
          : signals.vite
            ? "Vite project detected — choose static or server next."
            : signals.entry !== null
              ? `Server entry detected: ${signals.entry}`
              : "No framework signal found — choose how this app runs next.";
  return (
    <p className="field__hint">
      {result.repo !== null ? (
        <span className="mono">
          {result.repo.owner}/{result.repo.repo}
        </span>
      ) : null}
      {result.repo !== null ? " · " : ""}
      {summary}
      {signals?.startScript ? " · package.json start script available." : ""}
    </p>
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
