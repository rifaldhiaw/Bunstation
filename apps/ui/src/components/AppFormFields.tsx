import { parseGitHubRepoUrl } from "@bunstation/shared";
import { ChoicePills } from "./Choice.tsx";
import { Disclosure } from "./Disclosure.tsx";
import {
  ARTIFACT_CHOICE_LIST,
  DEPLOY_MODE_CHOICE_LIST,
  advancedSummary,
  fieldHint,
  fieldLabel,
  fieldPresets,
  planSummary,
  shapeFields,
  type AppField,
  type AppFormDraft,
  type AppShape,
  type PathField,
} from "../lib/app-form.ts";

interface AppFormFieldsProps {
  idPrefix: string;
  draft: AppFormDraft;
  shape: AppShape;
  errors: Partial<Record<AppField, string>>;
  advancedOpen: boolean;
  onAdvancedOpenChange: (open: boolean) => void;
  onChange: <K extends keyof AppFormDraft>(
    field: K,
    value: AppFormDraft[K],
  ) => void;
  showIdentity?: boolean;
  showShape?: boolean;
  omitFields?: readonly AppField[];
  showSummary?: boolean;
  disabled?: boolean;
}

export function AppFormFields({
  idPrefix,
  draft,
  shape,
  errors,
  advancedOpen,
  onAdvancedOpenChange,
  onChange,
  showIdentity = true,
  showShape = true,
  omitFields = [],
  showSummary = true,
  disabled = false,
}: AppFormFieldsProps) {
  const fields = shapeFields(shape);
  const omitted = new Set<AppField>(omitFields);
  const primaryInputs = fields.primary.filter(
    (field): field is PathField =>
      field !== "artifactMode" && !omitted.has(field),
  );
  const showArtifact = shape === "bun";
  const advancedFields = fields.advanced.filter(
    (field): field is PathField => !omitted.has(field),
  );
  const presets = fieldPresets(shape);
  const repo = parseGitHubRepoUrl(draft.repoUrl);
  const normalizedRepo =
    repo !== null && repo.url !== draft.repoUrl.trim() ? repo.url : null;

  return (
    <div className="flex flex-col gap-14">
      {showIdentity ? (
        <div className="grid grid-cols-2 gap-14 lt-640:grid-cols-1">
          <div className="flex flex-col gap-6">
            <FieldInput
              idPrefix={idPrefix}
              field="repoUrl"
              shape={shape}
              value={draft.repoUrl}
              error={errors.repoUrl}
              onChange={onChange}
              disabled={disabled}
            />
            {normalizedRepo !== null && errors.repoUrl === undefined ? (
              <span className="field__hint">
                Saved as <span className="mono">{normalizedRepo}</span>
              </span>
            ) : null}
          </div>
          <FieldInput
            idPrefix={idPrefix}
            field="name"
            shape={shape}
            value={draft.name}
            error={errors.name}
            onChange={onChange}
            disabled={disabled}
            deployMode={draft.deployMode}
          />
        </div>
      ) : null}

      {showShape ? (
        <>
          {primaryInputs.length > 0 ? (
            <div className="grid grid-cols-2 gap-14 lt-640:grid-cols-1">
              {primaryInputs.map((field) => (
                <FieldInput
                  key={field}
                  idPrefix={idPrefix}
                  field={field}
                  shape={shape}
                  value={draft[field]}
                  error={errors[field]}
                  onChange={onChange}
                  disabled={disabled}
                  deployMode={draft.deployMode}
                />
              ))}
            </div>
          ) : null}

          {presets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-8">
              <span className="text-12 text-ink-3">Presets</span>
              {presets.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="btn btn--quiet btn--small"
                  disabled={disabled}
                  onClick={() => onChange(preset.field, preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}

          {fields.advanced.length > 0 ? (
            <Disclosure
              summary="Advanced settings"
              detail={advancedSummary(shape, draft)}
              open={advancedOpen}
              onOpenChange={onAdvancedOpenChange}
            >
              <div className="grid grid-cols-2 gap-14 lt-640:grid-cols-1">
                {advancedFields.map((field) => (
                  <FieldInput
                    key={field}
                    idPrefix={idPrefix}
                    field={field}
                    shape={shape}
                    value={draft[field]}
                    error={errors[field]}
                    onChange={onChange}
                    disabled={disabled}
                    deployMode={draft.deployMode}
                  />
                ))}
              </div>
              {showArtifact ? (
                <ChoicePills
                  legend={fieldLabel("artifactMode")}
                  name={`${idPrefix}-artifactMode`}
                  value={draft.artifactMode}
                  options={ARTIFACT_CHOICE_LIST}
                  onChange={(mode) => onChange("artifactMode", mode)}
                  hint={fieldHint("artifactMode", shape)}
                  disabled={disabled}
                />
              ) : null}
            </Disclosure>
          ) : null}

          {showSummary ? (
            <p className="notice">{planSummary(draft, shape)}</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function DeployModeField({
  idPrefix,
  value,
  onChange,
  disabled = false,
  hint,
}: {
  idPrefix: string;
  value: AppFormDraft["deployMode"];
  onChange: <K extends keyof AppFormDraft>(
    field: K,
    value: AppFormDraft[K],
  ) => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <ChoicePills
      legend={fieldLabel("deployMode")}
      name={`${idPrefix}-deployMode`}
      value={value}
      options={DEPLOY_MODE_CHOICE_LIST}
      onChange={(mode) => onChange("deployMode", mode)}
      hint={hint}
      disabled={disabled}
    />
  );
}

export function FieldInput({
  idPrefix,
  field,
  shape,
  value,
  error,
  onChange,
  disabled,
  deployMode = "push",
}: {
  idPrefix: string;
  field: AppField;
  shape: AppShape;
  value: string;
  error: string | undefined;
  onChange: <K extends keyof AppFormDraft>(
    field: K,
    value: AppFormDraft[K],
  ) => void;
  disabled: boolean;
  deployMode?: AppFormDraft["deployMode"];
}) {
  const id = `${idPrefix}-${field}`;
  const errorId = `${id}-error`;
  return (
    <label className="field">
      <span className="field__label">{fieldLabel(field)}</span>
      <input
        id={id}
        className={
          field === "healthPath" ? "field__input mono" : "field__input"
        }
        value={value}
        placeholder={placeholderFor(field)}
        onChange={(event) => onChange(field, event.target.value)}
        disabled={disabled}
        aria-invalid={error !== undefined ? true : undefined}
        aria-describedby={error !== undefined ? errorId : undefined}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      {error !== undefined ? (
        <span id={errorId} className="field__error" role="alert">
          {error}
        </span>
      ) : (
        <span className="field__hint">
          {fieldHint(field, shape, deployMode)}
        </span>
      )}
    </label>
  );
}

function placeholderFor(field: AppField): string {
  switch (field) {
    case "name":
      return "api";
    case "repoUrl":
      return "https://github.com/owner/repo";
    case "rootDirectory":
      return "apps/api";
    case "entry":
      return "src/index.ts";
    case "outputDirectory":
      return "dist";
    case "healthPath":
      return "/";
    case "stagingBranch":
      return "main";
    case "artifactMode":
      return "";
    case "deployMode":
      return "";
  }
}

export function focusAppField(
  idPrefix: string,
  errors: Partial<Record<AppField, string>>,
): void {
  const first = Object.keys(errors)[0];
  if (first === undefined) return;
  window.requestAnimationFrame(() => {
    const element =
      document.getElementById(`${idPrefix}-${first}`) ??
      document.querySelector<HTMLElement>(`input[name="${idPrefix}-${first}"]`);
    if (element instanceof HTMLElement) element.focus();
  });
}
