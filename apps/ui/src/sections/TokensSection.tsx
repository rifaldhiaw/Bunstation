import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { AppWithEnvironments, DeployTokenMeta } from "@bunstation/shared";
import { api, type CreateDeployTokenInput } from "../lib/api.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { errorMessage, formatTime } from "../lib/format.ts";

interface TokensSectionProps {
  app: AppWithEnvironments;
  tokens: DeployTokenMeta[] | null;
  onTokenCreated: (token: DeployTokenMeta) => void;
  onTokenRevoked: (token: DeployTokenMeta) => void;
}

interface RevealedToken {
  token: string;
  meta: DeployTokenMeta;
}

export function TokensSection({
  app,
  tokens,
  onTokenCreated,
  onTokenRevoked,
}: TokensSectionProps) {
  const [label, setLabel] = useState("");
  const [refPrefix, setRefPrefix] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState<RevealedToken | null>(null);
  const [revokeConfirmId, setRevokeConfirmId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  useEffect(() => {
    setLabel("");
    setRefPrefix("");
    setFormError(null);
    setBusy(false);
    setRevealed(null);
    setRevokeConfirmId(null);
    setRevokingId(null);
    setRevokeError(null);
  }, [app.id]);

  const defaultPrefix = `refs/heads/${app.stagingBranch}`;
  const fromCi = app.deployMode === "ci";

  async function handleCreate(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError(null);

    const input: CreateDeployTokenInput = {};
    if (label.trim() !== "") input.label = label.trim();
    if (refPrefix.trim() !== "") input.refPrefix = refPrefix.trim();

    try {
      const created = await api.createToken(app.id, input);
      setRevealed({ token: created.token, meta: created.deployToken });
      onTokenCreated(created.deployToken);
      setLabel("");
      setRefPrefix("");
    } catch (caught) {
      setFormError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(tokenId: string): Promise<void> {
    if (revokingId !== null) return;
    setRevokingId(tokenId);
    setRevokeError(null);
    try {
      const { deployToken } = await api.revokeToken(tokenId);
      onTokenRevoked(deployToken);
      setRevokeConfirmId(null);
      if (revealed?.meta.id === tokenId) setRevealed(null);
    } catch (caught) {
      setRevokeError(errorMessage(caught));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <section className="sheet-section">
      <div className="section-head">
        <div>
          <h2 className="section-title">Deploy tokens</h2>
          <p className="section-note">
            {fromCi
              ? "This app deploys from CI. Create a token and call the deploy API; promote staging releases to production in Versions."
              : "Optional while this app deploys on push. Tokens deploy to staging; promote staging releases to production in Versions."}
          </p>
        </div>
      </div>

      <form
        className="token-form"
        onSubmit={(event) => void handleCreate(event)}
      >
        <label className="field">
          <span className="field__label">Label</span>
          <input
            className="field__input"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="GitHub Actions"
          />
          <span className="field__hint">Optional note for your team.</span>
        </label>

        <label className="field">
          <span className="field__label">Allowed ref prefix</span>
          <input
            className="field__input mono"
            value={refPrefix}
            onChange={(event) => setRefPrefix(event.target.value)}
            placeholder={defaultPrefix}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <span className="field__hint">
            Leave empty for <span className="mono">{defaultPrefix}</span>. Use{" "}
            <span className="mono">refs/</span> to allow any branch or tag.
          </span>
        </label>

        <div className="token-form__action">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? "Creating token..." : "Create token"}
          </button>
        </div>
      </form>

      {formError ? (
        <p className="form-error" role="alert">
          {formError}
        </p>
      ) : null}

      {revealed ? (
        <div className="token-reveal">
          <div className="flex flex-wrap items-start justify-between gap-14">
            <div>
              <h3 className="card-title">Staging token for {app.name}</h3>
              <p className="mt-4 text-125 text-ink-2">
                Shown once. Copy it now; the agent only keeps its hash.
              </p>
            </div>
            <CopyButton value={revealed.token} label="Copy token" autoFocus />
          </div>
          <code className="token-reveal__value">{revealed.token}</code>
          <div className="flex justify-end mt-10">
            <button
              type="button"
              className="btn btn--quiet btn--small"
              onClick={() => setRevealed(null)}
            >
              Done
            </button>
          </div>
        </div>
      ) : null}

      {tokens === null ? (
        <p className="loading-note">Reading tokens...</p>
      ) : tokens.length === 0 ? (
        <p className="empty-note">
          {fromCi
            ? "No deploy tokens yet. This app deploys from CI, so create one for your workflow."
            : "No deploy tokens yet. Create one for your GitHub Action or CI."}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Label</th>
                <th scope="col">Allowed refs</th>
                <th scope="col">Created</th>
                <th scope="col">Status</th>
                <th scope="col" className="cell-actions">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => {
                const revoked = token.revokedAt !== null;
                const confirming = revokeConfirmId === token.id;
                return (
                  <tr key={token.id}>
                    <td>
                      {token.label !== "" ? (
                        token.label
                      ) : (
                        <span className="text-ink-2">No label</span>
                      )}
                    </td>
                    <td>
                      <span className="mono">
                        {token.refPrefix ?? "Any ref"}
                      </span>
                    </td>
                    <td className="nowrap">{formatTime(token.createdAt)}</td>
                    <td>
                      <span className="token-status" data-revoked={revoked}>
                        {revoked ? "Revoked" : "Active"}
                      </span>
                    </td>
                    <td className="cell-actions">
                      {revoked ? null : confirming ? (
                        <span className="confirm-group">
                          <span className="text-125 text-ink-2">
                            Revoke this token?
                          </span>
                          <button
                            type="button"
                            className="btn btn--danger btn--small"
                            onClick={() => void handleRevoke(token.id)}
                            disabled={revokingId === token.id}
                          >
                            {revokingId === token.id ? "Revoking..." : "Revoke"}
                          </button>
                          <button
                            type="button"
                            className="btn btn--quiet btn--small"
                            onClick={() => {
                              setRevokeConfirmId(null);
                              setRevokeError(null);
                            }}
                            disabled={revokingId === token.id}
                          >
                            Keep
                          </button>
                          {revokeError ? (
                            <span className="field__error" role="alert">
                              {revokeError}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--quiet btn--small"
                          onClick={() => {
                            setRevokeConfirmId(token.id);
                            setRevokeError(null);
                          }}
                        >
                          Revoke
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
