import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { AppWithEnvironments } from "@bunstation/shared";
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

const ID_PREFIX = "new-app";

interface NewAppDialogProps {
  open: boolean;
  takenNames: ReadonlySet<string>;
  onClose: () => void;
  onCreated: (app: AppWithEnvironments) => void;
}

export function NewAppDialog({
  open,
  takenNames,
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

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setDraft(APP_FORM_DEFAULTS);
    setShape("detect");
    setNameEdited(false);
    setAdvancedOpen(false);
    setErrors({});
    setFormError(null);
    setBusy(false);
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
      return;
    }

    setErrors({});
    setFormError(null);
    setBusy(true);
    try {
      const { app } = await api.createApp(buildCreateInput(draft, shape));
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
