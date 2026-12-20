import { useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  EnvironmentName,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import {
  APEX_SUBDOMAIN,
  environmentTitle,
  errorMessage,
  publicHostname,
  subdomainLabelFor,
} from "../lib/format.ts";

interface HostnamesSectionProps {
  app: AppWithEnvironments;
  cloudflare: CloudflareStatus | null;
  onAppsChanged: () => Promise<AppWithEnvironments[]>;
}

const ENVIRONMENTS: readonly EnvironmentName[] = ["staging", "production"];

function savedSubdomain(
  app: AppWithEnvironments,
  environment: EnvironmentName,
): string {
  return (
    app.environments.find((entry) => entry.name === environment)?.subdomain ??
    ""
  );
}

function normalizeDraft(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

export function HostnamesSection({
  app,
  cloudflare,
  onAppsChanged,
}: HostnamesSectionProps) {
  const [environment, setEnvironment] = useState<EnvironmentName>("staging");
  const [drafts, setDrafts] = useState<Record<EnvironmentName, string>>(() => ({
    staging: savedSubdomain(app, "staging"),
    production: savedSubdomain(app, "production"),
  }));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const connected = cloudflare?.connected === true;
  const apiMode = connected && cloudflare?.mode === "api";
  const zoneName = apiMode ? (cloudflare?.zoneName ?? null) : null;
  const draft = drafts[environment];
  const defaultLabel = subdomainLabelFor(app.name, environment, null);
  const previewHostname =
    zoneName !== null
      ? publicHostname(app.name, environment, zoneName, normalizeDraft(draft))
      : null;

  function selectEnvironment(next: EnvironmentName): void {
    if (saving || next === environment) return;
    setEnvironment(next);
    setSaveError(null);
    setSavedNote(null);
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    setSavedNote(null);
    try {
      const { environment: saved } = await api.setSubdomain(
        app.id,
        environment,
        normalizeDraft(draft),
      );
      setDrafts((current) => ({
        ...current,
        [environment]: saved.subdomain ?? "",
      }));
      const hostname =
        zoneName !== null
          ? publicHostname(app.name, environment, zoneName, saved.subdomain)
          : null;
      setSavedNote(
        hostname !== null
          ? `${environmentTitle(environment)} is served at ${hostname}.`
          : `${environmentTitle(environment)} saved.`,
      );
      await onAppsChanged();
    } catch (caught) {
      setSaveError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="sheet-section" aria-labelledby="hostnames-title">
      <div className="section-head">
        <div>
          <h2 id="hostnames-title" className="section-title">
            Hostnames
          </h2>
          <p className="section-note">
            Bunstation routes one hostname per environment under your connected
            Cloudflare zone. Name its subdomain here, or use{" "}
            <span className="mono">{APEX_SUBDOMAIN}</span> for the zone root.
          </p>
        </div>
      </div>

      {!connected ? (
        <p className="empty-note">
          Connect Cloudflare on the Cloudflare page to name generated hostnames.
        </p>
      ) : !apiMode ? (
        <p className="empty-note">
          Generated hostnames need a Cloudflare API token connection. Token mode
          routes the hostnames you add in Cloudflare.
        </p>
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
              </button>
            ))}
          </div>

          <label className="field">
            <span className="field__label">Subdomain</span>
            <input
              className="field__input mono"
              value={draft}
              onChange={(event) => {
                setDrafts((current) => ({
                  ...current,
                  [environment]: event.target.value,
                }));
                setSavedNote(null);
              }}
              placeholder={defaultLabel}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="field__hint">
              Leave empty for <span className="mono">{defaultLabel}</span>, or
              use <span className="mono">{APEX_SUBDOMAIN}</span> for the zone
              root.
              {previewHostname !== null ? (
                <>
                  {" "}
                  {environmentTitle(environment)} is served at{" "}
                  <span className="mono">{previewHostname}</span>.
                </>
              ) : null}
            </span>
          </label>

          {saveError ? (
            <p className="form-error" role="alert">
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
              type="submit"
              className="btn btn--primary"
              disabled={saving}
            >
              {saving
                ? "Saving..."
                : `Save ${environmentTitle(environment).toLowerCase()} hostname`}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
