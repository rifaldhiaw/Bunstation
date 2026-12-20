import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  CustomDomainInfo,
  EnvironmentName,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import {
  environmentTitle,
  errorMessage,
  publicHostname,
} from "../lib/format.ts";

interface CustomDomainsSectionProps {
  app: AppWithEnvironments;
  cloudflare: CloudflareStatus | null;
}

const ENVIRONMENTS: readonly EnvironmentName[] = ["staging", "production"];

export function CustomDomainsSection({
  app,
  cloudflare,
}: CustomDomainsSectionProps) {
  const [domains, setDomains] = useState<CustomDomainInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [environment, setEnvironment] = useState<EnvironmentName>("staging");
  const [hostname, setHostname] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeConfirmId, setRemoveConfirmId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.customDomains(app.id);
      setDomains(data.domains);
      setLoadError(null);
    } catch (caught) {
      setLoadError(errorMessage(caught));
    }
  }, [app.id]);

  useEffect(() => {
    setDomains(null);
    setLoadError(null);
    setEnvironment("staging");
    setHostname("");
    setFormError(null);
    setNote(null);
    setBusy(false);
    setRemoveConfirmId(null);
    setRemovingId(null);
    setRemoveError(null);
    void load();
  }, [load]);

  const connected = cloudflare?.connected === true;
  const apiMode = connected && cloudflare?.mode === "api";
  const zoneName = apiMode ? (cloudflare?.zoneName ?? null) : null;

  async function handleAdd(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError(null);
    setNote(null);

    const trimmed = hostname.trim();
    if (trimmed === "") {
      setFormError("Enter a hostname like app.example.org.");
      setBusy(false);
      return;
    }

    try {
      const { domain } = await api.addCustomDomain(
        app.id,
        environment,
        trimmed,
      );
      setDomains((current) => [
        domain,
        ...(current ?? []).filter((item) => item.id !== domain.id),
      ]);
      setHostname("");
      setNote(
        `Added ${domain.hostname} on ${environmentTitle(
          domain.environment,
        )}. The tunnel now routes it to that environment.`,
      );
      await load();
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(domainId: string): Promise<void> {
    if (removingId !== null) return;
    setRemovingId(domainId);
    setRemoveError(null);
    setNote(null);
    try {
      await api.removeCustomDomain(domainId);
      setDomains((current) =>
        (current ?? []).filter((item) => item.id !== domainId),
      );
      setRemoveConfirmId(null);
      await load();
    } catch (caught) {
      setRemoveError(errorMessage(caught));
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <section className="sheet-section" aria-labelledby="custom-domains-title">
      <div className="section-head">
        <div>
          <h2 id="custom-domains-title" className="section-title">
            Custom domains
          </h2>
          <p className="section-note">
            Point your own hostname at this app's staging or production
            environment. Bunstation creates the Cloudflare CNAME record for the
            tunnel in the zone that holds the domain.
          </p>
        </div>
      </div>

      {!connected ? (
        <p className="empty-note">
          Connect Cloudflare on the Cloudflare page to add custom domains.
        </p>
      ) : !apiMode ? (
        <p className="empty-note">
          Custom domains need a Cloudflare API token connection. Token mode only
          routes the zone's default hostnames.
        </p>
      ) : (
        <form
          className="token-form"
          onSubmit={(event) => void handleAdd(event)}
        >
          <label className="field">
            <span className="field__label">Environment</span>
            <select
              className="field__input"
              value={environment}
              onChange={(event) =>
                setEnvironment(event.target.value as EnvironmentName)
              }
            >
              {ENVIRONMENTS.map((name) => (
                <option key={name} value={name}>
                  {environmentTitle(name)}
                </option>
              ))}
            </select>
            <span className="field__hint">
              Requests to the custom hostname are sent to this environment.
            </span>
          </label>

          <label className="field">
            <span className="field__label">Hostname</span>
            <input
              className="field__input mono"
              value={hostname}
              onChange={(event) => setHostname(event.target.value)}
              placeholder="app.example.org"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="field__hint">
              The domain must be in a zone of the same Cloudflare account
              {zoneName !== null ? (
                <>
                  {" "}
                  (for example <span className="mono">{zoneName}</span>, or
                  another zone in that account)
                </>
              ) : null}
              . The generated hostname{" "}
              <span className="mono">
                {zoneName !== null
                  ? publicHostname(app.name, environment, zoneName)
                  : `${app.name}${
                      environment === "staging" ? "-staging" : ""
                    }.example.org`}
              </span>{" "}
              stays available.
            </span>
          </label>

          <div className="token-form__action">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? "Adding domain..." : "Add domain"}
            </button>
          </div>
        </form>
      )}

      {formError ? (
        <p className="form-error" role="alert">
          {formError}
        </p>
      ) : null}
      {note ? (
        <p className="env-saved" role="status">
          {note}
        </p>
      ) : null}

      {loadError ? (
        <ErrorBanner message={loadError} onRetry={() => void load()} />
      ) : null}

      {domains === null ? (
        loadError === null ? (
          <p className="loading-note">Reading custom domains...</p>
        ) : null
      ) : domains.length === 0 ? (
        <p className="empty-note">
          No custom domains yet. Add one to give {app.name} a hostname of its
          own.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Hostname</th>
                <th scope="col">Environment</th>
                <th scope="col">Zone</th>
                <th scope="col" className="cell-actions">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {domains.map((domain) => {
                const confirming = removeConfirmId === domain.id;
                return (
                  <tr key={domain.id}>
                    <td>
                      <a
                        className="mono text-ink"
                        href={domain.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {domain.hostname}
                      </a>
                    </td>
                    <td>{environmentTitle(domain.environment)}</td>
                    <td>
                      <span className="mono text-ink-2">{domain.zoneName}</span>
                    </td>
                    <td className="cell-actions">
                      {confirming ? (
                        <span className="confirm-group">
                          <span className="text-125 text-ink-2">
                            Remove this?
                          </span>
                          <button
                            type="button"
                            className="btn btn--danger btn--small"
                            onClick={() => void handleRemove(domain.id)}
                            disabled={removingId === domain.id}
                          >
                            {removingId === domain.id
                              ? "Removing..."
                              : "Remove"}
                          </button>
                          <button
                            type="button"
                            className="btn btn--quiet btn--small"
                            onClick={() => {
                              setRemoveConfirmId(null);
                              setRemoveError(null);
                            }}
                            disabled={removingId === domain.id}
                          >
                            Keep
                          </button>
                          {removeError ? (
                            <span className="field__error" role="alert">
                              {removeError}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--quiet btn--small"
                          onClick={() => {
                            setRemoveConfirmId(domain.id);
                            setRemoveError(null);
                          }}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
