import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  Deployment,
  Environment,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import {
  defaultRef,
  environmentTitle,
  errorMessage,
  validateDeployForm,
} from "../lib/format.ts";

interface DeployFormProps {
  app: AppWithEnvironments;
  environment: Environment;
  initialSha: string;
  onCancel: () => void;
  onQueued: (deployment: Deployment) => void;
}

export function DeployForm({
  app,
  environment,
  initialSha,
  onCancel,
  onQueued,
}: DeployFormProps) {
  const title = environmentTitle(environment.name).toLowerCase();
  const [ref, setRef] = useState(
    defaultRef(environment.name, app.stagingBranch),
  );
  const [sha, setSha] = useState(initialSha);
  const [errors, setErrors] = useState<{ ref?: string; sha?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRef(defaultRef(environment.name, app.stagingBranch));
    setSha(initialSha);
    setErrors({});
    setError(null);
  }, [app.id, app.stagingBranch, environment.name, initialSha]);

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;

    const nextErrors = validateDeployForm(ref, sha);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setBusy(true);
    setError(null);
    try {
      const { deployment } = await api.deploy(
        app.id,
        environment.name,
        ref.trim(),
        sha.trim().toLowerCase(),
      );
      onQueued(deployment);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="card p-18 px-20 pb-20 max-w-820 mt-16"
      onSubmit={(event) => void handleSubmit(event)}
      aria-label={`Deploy to ${title}`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-18 gap-y-8">
        <h3 className="card-title">Deploy to {title}</h3>
        <p className="text-13 text-ink-2">
          The ref and commit are recorded in the release manifest.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-14 mt-14 lt-900:grid-cols-1">
        <label className="field">
          <span className="field__label">Git ref</span>
          <input
            className="field__input mono"
            value={ref}
            onChange={(event) => setRef(event.target.value)}
            placeholder={
              environment.name === "production"
                ? "refs/tags/v1.0.0"
                : `refs/heads/${app.stagingBranch}`
            }
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={errors.ref ? true : undefined}
          />
          <span className="field__hint">
            Full ref, such as <span className="mono">refs/heads/main</span> or{" "}
            <span className="mono">refs/tags/v1.0.0</span>.
          </span>
          {errors.ref ? (
            <span className="field__error" role="alert">
              {errors.ref}
            </span>
          ) : null}
        </label>

        <label className="field">
          <span className="field__label">Commit SHA</span>
          <input
            className="field__input mono"
            value={sha}
            onChange={(event) => setSha(event.target.value)}
            placeholder="40-character commit SHA"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={errors.sha ? true : undefined}
          />
          {errors.sha ? (
            <span className="field__error" role="alert">
              {errors.sha}
            </span>
          ) : (
            <span className="field__hint">The commit that will be built.</span>
          )}
        </label>
      </div>

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="actions mt-16">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "Starting deploy..." : `Deploy to ${title}`}
        </button>
        <button
          type="button"
          className="btn btn--quiet"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
