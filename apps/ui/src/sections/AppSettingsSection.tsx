import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { AppWithEnvironments } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { Dialog } from "../components/Dialog.tsx";
import { ChoiceCards } from "../components/Choice.tsx";
import {
  AppFormFields,
  DeployModeField,
  focusAppField,
} from "../components/AppFormFields.tsx";
import {
  ARTIFACT_CHOICES,
  DEPLOY_MODE_CHOICES,
  SHAPE_CHOICES,
  appFormError,
  buildUpdateInput,
  draftFromApp,
  isAdvancedDefault,
  shapeDraft,
  shapeFromApp,
  validateAppForm,
  type AppField,
  type AppFormDraft,
  type AppShape,
} from "../lib/app-form.ts";

const ID_PREFIX = "app-settings";

interface AppSettingsSectionProps {
  app: AppWithEnvironments;
  onAppsChanged: () => Promise<AppWithEnvironments[]>;
}

export function AppSettingsSection({
  app,
  onAppsChanged,
}: AppSettingsSectionProps) {
  const [editOpen, setEditOpen] = useState(false);
  const [draft, setDraft] = useState<AppFormDraft>(() => draftFromApp(app));
  const [shape, setShape] = useState<AppShape>(() => shapeFromApp(app));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<AppField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editOpen) return;
    const nextDraft = draftFromApp(app);
    const nextShape = shapeFromApp(app);
    setDraft(nextDraft);
    setShape(nextShape);
    setAdvancedOpen(!isAdvancedDefault(nextShape, nextDraft));
    setErrors({});
    setFormError(null);
    setBusy(false);
  }, [editOpen, app]);

  function update<K extends keyof AppFormDraft>(
    field: K,
    value: AppFormDraft[K],
  ): void {
    setDraft((current) => ({ ...current, [field]: value }));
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
    setDraft(nextDraft);
    setErrors({});
    setFormError(null);
    setAdvancedOpen(!isAdvancedDefault(next, nextDraft));
  }

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;

    const nextErrors = validateAppForm(draft, shape, { mode: "update" });
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setFormError(null);
      focusAppField(ID_PREFIX, nextErrors);
      return;
    }

    setErrors({});
    setFormError(null);
    setBusy(true);
    try {
      await api.updateApp(app.id, buildUpdateInput(draft, shape));
      setEditOpen(false);
      await onAppsChanged();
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
      <dl className="facts grid-cols-7 gap-16 card p-16 px-20 pb-18 lt-1020:grid-cols-2 lt-520:grid-cols-1 lt-520:gap-12">
        <SpecItem
          label="Deploys"
          value={DEPLOY_MODE_CHOICES[app.deployMode].title}
        />
        <SpecItem
          label="Root"
          value={app.rootDirectory ?? "Repository root"}
          mono={app.rootDirectory !== null}
        />
        <SpecItem
          label="Entry"
          value={
            app.startScript
              ? "package.json start script"
              : (app.entry ??
                (app.outputDirectory !== null
                  ? "Served by Bunstation"
                  : "Detect after build"))
          }
          mono={app.startScript || app.entry !== null}
        />
        <SpecItem
          label="Build output"
          value={app.outputDirectory ?? "None"}
          mono={app.outputDirectory !== null}
        />
        <SpecItem
          label="Artifact"
          value={ARTIFACT_CHOICES[app.artifactMode].title}
        />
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
            <DeployModeField
              idPrefix={ID_PREFIX}
              value={draft.deployMode}
              onChange={update}
              disabled={busy}
            />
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
              errors={errors}
              advancedOpen={advancedOpen}
              onAdvancedOpenChange={setAdvancedOpen}
              onChange={update}
              showIdentity={false}
              disabled={busy}
            />
            {formError !== null ? (
              <p className="form-error" role="alert">
                {formError}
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
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </div>
  );
}
